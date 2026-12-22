import { decodificarOnda } from '@/whatsapp/onda-audio';
import { conteudoDaLocalizacao } from '@/whatsapp/localizacao';
import {
  DataTypeWhatsapp,
  MessageAck,
  MessageData,
  MessageTypes,
  Reaction,
  WhatsappWebhookPayload,
} from '@types';
import {
  EvolutionEditedData,
  EvolutionMessageKey,
  EvolutionCallData,
  EvolutionChatData,
  EvolutionConnectionData,
  EvolutionContextInfo,
  EvolutionDeleteData,
  EvolutionEvent,
  EvolutionMediaContent,
  EvolutionMessageContent,
  EvolutionQrCodeData,
  EvolutionStatus,
  EvolutionUpdateData,
  EvolutionUpsertData,
  EvolutionWebhookBody,
} from './evolution.types';
import { ProviderChamada } from '../whatsapp-provider.interface';

/**
 * Traduz o formato da Evolution API (Baileys) para o vocabulário interno.
 *
 * O objetivo é que nada acima da camada de provider precise conhecer a
 * Evolution: os handlers de `SupportChatsService` e o `MessagesService`
 * continuam recebendo `MessageData`/`Reaction` como antes.
 */

/** Tipos Baileys → `MessageTypes` interno. */
const MESSAGE_TYPE_MAP: Record<string, MessageTypes> = {
  conversation: MessageTypes.TEXT,
  extendedTextMessage: MessageTypes.TEXT,
  imageMessage: MessageTypes.IMAGE,
  videoMessage: MessageTypes.VIDEO,
  ptvMessage: MessageTypes.VIDEO,
  audioMessage: MessageTypes.AUDIO,
  documentMessage: MessageTypes.DOCUMENT,
  documentWithCaptionMessage: MessageTypes.DOCUMENT,
  stickerMessage: MessageTypes.STICKER,
  contactMessage: MessageTypes.CONTACT_CARD,
  contactsArrayMessage: MessageTypes.CONTACT_CARD_MULTI,
  locationMessage: MessageTypes.LOCATION,
  reactionMessage: MessageTypes.REACTION,
  protocolMessage: MessageTypes.PROTOCOL,
  pollCreationMessage: MessageTypes.POLL_CREATION,
  pollUpdateMessage: MessageTypes.POLL_CREATION,
  templateMessage: MessageTypes.TEMPLATE_BUTTON_REPLY,
  // A mensagem *com* os botões, distinta da resposta do contato logo abaixo.
  // Sem entrada própria no enum, cai no mesmo tipo do template - o que
  // importa é o `content` chegar preenchido, já que o front escolhe a bolha
  // por `is_media`, não pelo tipo.
  buttonsMessage: MessageTypes.TEMPLATE_BUTTON_REPLY,
  listMessage: MessageTypes.LIST,
  buttonsResponseMessage: MessageTypes.BUTTONS_RESPONSE,
  listResponseMessage: MessageTypes.LIST_RESPONSE,
  templateButtonReplyMessage: MessageTypes.BUTTONS_RESPONSE,
  editedMessage: MessageTypes.TEXT,
};

/** Status textual da Evolution → escala numérica de ack usada no banco. */
const STATUS_ACK_MAP: Record<string, MessageAck> = {
  [EvolutionStatus.ERROR]: MessageAck.ACK_ERROR,
  [EvolutionStatus.PENDING]: MessageAck.ACK_PENDING,
  [EvolutionStatus.SERVER_ACK]: MessageAck.ACK_SERVER,
  [EvolutionStatus.DELIVERY_ACK]: MessageAck.ACK_DEVICE,
  [EvolutionStatus.READ]: MessageAck.ACK_READ,
  [EvolutionStatus.PLAYED]: MessageAck.ACK_PLAYED,
};

const MEDIA_KEYS: (keyof EvolutionMessageContent)[] = [
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'documentMessage',
  'stickerMessage',
  'ptvMessage',
];

export class EvolutionMapper {
  /** Nome do evento da Evolution → tipo interno. Null descarta o evento. */
  static mapEventType(event: string): DataTypeWhatsapp | null {
    switch (event) {
      case EvolutionEvent.MESSAGES_UPSERT:
      case EvolutionEvent.SEND_MESSAGE:
        return DataTypeWhatsapp.MESSAGE_CREATE;
      case EvolutionEvent.MESSAGES_UPDATE:
        return DataTypeWhatsapp.MESSAGE_ACK;
      case EvolutionEvent.MESSAGES_EDITED:
      // A Evolution separa a edição por origem: `messages.edited` quando parte
      // do contato, `send.message.update` quando parte da nossa instância. Para
      // nós é a mesma coisa - o texto da mensagem mudou.
      case EvolutionEvent.SEND_MESSAGE_UPDATE:
        return DataTypeWhatsapp.MESSAGE_EDIT;
      case EvolutionEvent.MESSAGES_DELETE:
        return DataTypeWhatsapp.MESSAGE_REVOKED_EVERYONE;
      case EvolutionEvent.QRCODE_UPDATED:
        return DataTypeWhatsapp.QR_RECEIVED;
      case EvolutionEvent.CALL:
        return DataTypeWhatsapp.INCOMING_CALL;
      case EvolutionEvent.CONTACTS_UPDATE:
      case EvolutionEvent.CONTACTS_UPSERT:
        return DataTypeWhatsapp.CONTACT_CHANGED;
      // CHATS_UPDATE não é roteado: chega apenas com `remoteJid` (em formato
      // `@lid`) e `instanceId`, sem o `unreadCount` que justificaria tratá-lo.
      // A contagem de não lidas é mantida por nós, em `SupportChatsService`.
      case EvolutionEvent.CONNECTION_UPDATE:
        // Resolvido em mapConnectionState: o `state` decide entre ready e disconnected.
        return DataTypeWhatsapp.STATE_CHANGED;
      default:
        return null;
    }
  }

  /**
   * `connection.update` cobre vários estados; converte para o tipo interno
   * correspondente. Retorna null para estados intermediários sem interesse.
   */
  static mapConnectionState(data: EvolutionConnectionData): DataTypeWhatsapp | null {
    switch (data?.state) {
      case 'open':
        return DataTypeWhatsapp.READY;
      case 'close':
      case 'refused':
        return DataTypeWhatsapp.DISCONNECTED;
      case 'connecting':
        return null;
      default:
        return null;
    }
  }

  /** JID do chat, para agrupar jobs por conversa. Aceita os dois shapes. */
  static extractRemoteJid(event: string, data: unknown): string | null {
    if (!data) return null;

    switch (event) {
      case EvolutionEvent.MESSAGES_UPSERT:
      case EvolutionEvent.SEND_MESSAGE:
        return (data as EvolutionUpsertData).key?.remoteJid ?? null;
      case EvolutionEvent.MESSAGES_UPDATE:
        return (data as EvolutionUpdateData).remoteJid ?? null;
      // `messages.edited` (o contato editou) vem no formato do upsert. Faltava
      // aqui: sem `remoteJid`, o interpretador descartava toda edição do
      // contato antes de chegar ao handler.
      case EvolutionEvent.MESSAGES_EDITED:
      case EvolutionEvent.SEND_MESSAGE_UPDATE:
        // Apesar do nome parecido com `messages.update`, este traz a chave
        // aninhada, como o upsert - e não o `remoteJid` no topo.
        return (
          (data as EvolutionEditedData).key?.remoteJid ??
          (data as EvolutionUpdateData).remoteJid ??
          null
        );
      case EvolutionEvent.MESSAGES_DELETE: {
        // A revogação chega ora achatada, ora com a chave aninhada em `key`,
        // conforme a origem (celular do atendente ou a própria API).
        const del = data as EvolutionDeleteData & { key?: { remoteJid?: string } };
        return del.remoteJid ?? del.key?.remoteJid ?? null;
      }
      case EvolutionEvent.CALL: {
        const call = Array.isArray(data) ? data[0] : (data as EvolutionCallData);
        return call?.from ?? null;
      }
      case EvolutionEvent.CHATS_UPDATE: {
        const chat = Array.isArray(data) ? data[0] : (data as EvolutionChatData);
        return chat?.remoteJid ?? chat?.id ?? null;
      }
      default:
        return null;
    }
  }

  /**
   * `call` → dados da chamada, já normalizados.
   *
   * A Evolution às vezes entrega o objeto, às vezes um array de um elemento -
   * mesmo comportamento de `chats.update`.
   */
  static mapCall(data: unknown): ProviderChamada | null {
    const call = (Array.isArray(data) ? data[0] : data) as EvolutionCallData;
    if (!call?.from) return null;

    return {
      callId: call.id ?? '',
      remoteJid: call.from,
      status: call.status ?? 'offer',
      isVideo: Boolean(call.isVideo),
      isGroup: Boolean(call.isGroup),
      recebidaEm: call.date ? new Date(call.date) : new Date(),
    };
  }

  /**
   * `messages.upsert` / `send.message` → `MessageData`.
   *
   * Mantém a forma que `MessagesService` já consome, incluindo o `_data` que no
   * whatsapp-web.js carregava os dados da mensagem citada.
   */
  static mapUpsert(data: EvolutionUpsertData): MessageData {
    const { key, message, messageType, messageTimestamp, pushName, status, source } = data;
    const contextInfo = data.contextInfo ?? this.extractContextInfo(message);
    const mediaContent = this.extractMediaContent(message);
    const type = this.mapMessageType(messageType, message, key?.isViewOnce);
    const remoteJid = key?.remoteJid ?? '';

    return {
      ack: this.mapStatusToAck(status, key?.fromMe ?? false),
      author: key?.participant,
      deviceType: source ?? 'unknown',
      body: this.extractBody(message, type, mediaContent),
      isStatus: remoteJid === 'status@broadcast',
      isGif: Boolean(message?.videoMessage?.gifPlayback),
      isEphemeral: Boolean(contextInfo?.expiration),
      from: key?.fromMe ? '' : remoteJid,
      fromMe: key?.fromMe ?? false,
      hasMedia: Boolean(mediaContent) && type !== MessageTypes.VIEW_ONCE,
      hasQuotedMsg: Boolean(contextInfo?.stanzaId),
      hasReaction: false,
      duration: String(message?.audioMessage?.seconds ?? mediaContent?.seconds ?? ''),
      waveform: decodificarOnda(message?.audioMessage?.waveform) ?? undefined,
      stickerComAudio: Boolean(message?.stickerMessage?.audioMessage),
      id: {
        fromMe: key?.fromMe ?? false,
        remote: remoteJid,
        id: key?.id ?? '',
        _serialized: `${key?.fromMe ? 'true' : 'false'}_${remoteJid}_${key?.id ?? ''}`,
      },
      // O `isForwarded` pode vir no contextInfo do topo ou no da mídia.
      isForwarded: Boolean(
        contextInfo?.isForwarded || this.extractContextInfo(message)?.isForwarded,
      ),
      forwardingScore: 0,
      isStarred: false,
      location: undefined,
      vCards: this.extractVCards(message),
      mentionedIds: contextInfo?.mentionedJid ?? [],
      groupMentions: [],
      timestamp: Number(messageTimestamp) || Math.floor(Date.now() / 1000),
      to: key?.fromMe ? remoteJid : '',
      type,
      links: [],
      orderId: undefined,
      rawData: data as unknown as object,
      pollName: undefined,
      pollOptions: undefined,
      allowMultipleAnswers: undefined,
      _data: {
        notifyName: pushName ?? '',
        quotedStanzaID: contextInfo?.stanzaId,
        quotedParticipant: contextInfo?.participant,
        quotedRemoteJid: remoteJid,
        quotedMsg: contextInfo?.quotedMessage
          ? { body: this.extractQuotedBody(contextInfo.quotedMessage) }
          : undefined,
      },
    } as MessageData;
  }

  /**
   * `messages.update` → `MessageData` parcial, o suficiente para o fluxo de ack
   * (que consome apenas `id.id` e `ack`).
   */
  static mapUpdate(data: EvolutionUpdateData): MessageData {
    const remoteJid = data.remoteJid ?? '';

    return {
      ack: this.mapStatusToAck(data.status, data.fromMe ?? false, MessageAck.ACK_SERVER),
      deviceType: 'unknown',
      body: '',
      isStatus: false,
      isGif: false,
      isEphemeral: false,
      from: data.fromMe ? '' : remoteJid,
      fromMe: data.fromMe ?? false,
      hasMedia: false,
      hasQuotedMsg: false,
      hasReaction: false,
      duration: '',
      id: {
        fromMe: data.fromMe ?? false,
        remote: remoteJid,
        id: data.keyId ?? '',
        _serialized: `${data.fromMe ? 'true' : 'false'}_${remoteJid}_${data.keyId ?? ''}`,
      },
      isForwarded: false,
      forwardingScore: 0,
      isStarred: false,
      vCards: [],
      mentionedIds: [],
      groupMentions: [],
      timestamp: Math.floor(Date.now() / 1000),
      to: data.fromMe ? remoteJid : '',
      type: MessageTypes.TEXT,
      links: [],
      rawData: data as unknown as object,
      _data: { notifyName: '' },
    } as MessageData;
  }

  /**
   * Mensagem editada.
   *
   * Dois formatos convivem, conforme a origem da alteração:
   *
   * - `messages.edited` (o contato editou) chega no formato de upsert, com o
   *   texto novo no lugar do antigo;
   * - `send.message.update` (nós editamos) chega achatado, com o texto em
   *   `editedMessage.extendedTextMessage.text` e sem os campos de contexto.
   */
  static mapEdited(data: EvolutionUpsertData & EvolutionEditedData): MessageData {
    // Editar a legenda de uma mídia traz o nó dela (`imageMessage` etc.) com a
    // legenda nova em `caption` - não os campos de texto. Sem ler daqui, a
    // edição caía no `mapUpsert`, que não acha nada e devolve `body` vazio:
    // a legenda era apagada da mensagem.
    const midiaEditada = data.editedMessage
      ? this.extractMediaContent(data.editedMessage as EvolutionMessageContent)
      : null;

    const textoEditado =
      data.editedMessage?.extendedTextMessage?.text ??
      data.editedMessage?.conversation ??
      (midiaEditada ? (midiaEditada.caption ?? '') : null);

    // Sem `editedMessage` é o formato de upsert, que o mapa padrão resolve.
    if (textoEditado === null) {
      return this.mapUpsert(data);
    }

    const chave = data.key ?? ({} as EvolutionMessageKey);
    const remoteJid = chave.remoteJid ?? '';

    return {
      id: {
        fromMe: chave.fromMe ?? true,
        remote: remoteJid,
        id: chave.id ?? '',
        _serialized: `${chave.fromMe ?? true}_${remoteJid}_${chave.id ?? ''}`,
      },
      body: textoEditado,
      // O tipo real da mídia, não `TEXT`: a mensagem editada continua sendo a
      // imagem/vídeo que era, e o `saveMessage` grava este campo.
      type: midiaEditada
        ? this.mapMessageType(
            // A chave do nó (`imageMessage`, `videoMessage`...) é o que o mapa
            // de tipos espera - sem ela o tipo sairia `unknown`.
            Object.keys(data.editedMessage ?? {}).find((k) => k in MESSAGE_TYPE_MAP) ?? '',
            data.editedMessage as EvolutionMessageContent,
          )
        : MessageTypes.TEXT,
      // `timestampMs` vem em milissegundos, ao contrário do `messageTimestamp`
      // do upsert, que é em segundos.
      timestamp: Math.floor((data.timestampMs ?? Date.now()) / 1000),
      from: remoteJid,
      to: remoteJid,
      fromMe: chave.fromMe ?? true,
      hasMedia: Boolean(midiaEditada),
      links: [],
      rawData: data as unknown as object,
      _data: { notifyName: '' },
    } as MessageData;
  }

  /**
   * `messages.delete` → `MessageData` com `protocolMessageKey`, que é onde o
   * fluxo de revogação busca o id da mensagem original.
   */
  static mapDeleted(data: EvolutionDeleteData): MessageData {
    // Duas formas convivem aqui: achatada (revogação vinda do aparelho) e com
    // `key` aninhado (revogação pedida pela API). No aninhado, `data.id` é o id
    // interno da Evolution - a chave do WhatsApp está em `key.id`.
    const chave = (data as EvolutionDeleteData & { key?: EvolutionDeleteData }).key;
    const remoteJid = data.remoteJid ?? chave?.remoteJid ?? '';
    const fromMe = data.fromMe ?? chave?.fromMe ?? false;
    const messageId = chave?.id ?? data.id ?? '';

    data = { ...data, remoteJid, fromMe, id: messageId };

    return {
      ack: MessageAck.ACK_ERROR,
      deviceType: 'unknown',
      body: '',
      isStatus: false,
      isGif: false,
      isEphemeral: false,
      from: data.fromMe ? '' : remoteJid,
      fromMe: data.fromMe ?? false,
      hasMedia: false,
      hasQuotedMsg: false,
      hasReaction: false,
      duration: '',
      id: {
        fromMe: data.fromMe ?? false,
        remote: remoteJid,
        id: data.id ?? '',
        _serialized: `${data.fromMe ? 'true' : 'false'}_${remoteJid}_${data.id ?? ''}`,
      },
      protocolMessageKey: {
        fromMe: data.fromMe ?? false,
        remote: remoteJid,
        id: data.id ?? '',
        _serialized: `${data.fromMe ? 'true' : 'false'}_${remoteJid}_${data.id ?? ''}`,
      },
      isForwarded: false,
      forwardingScore: 0,
      isStarred: false,
      vCards: [],
      mentionedIds: [],
      groupMentions: [],
      timestamp: Math.floor(Date.now() / 1000),
      to: data.fromMe ? remoteJid : '',
      type: MessageTypes.REVOKED,
      links: [],
      rawData: data as unknown as object,
      _data: { notifyName: '' },
    } as MessageData;
  }

  /** Reação: na Evolution chega como uma mensagem com `reactionMessage`. */
  static mapReaction(data: EvolutionUpsertData): Reaction | null {
    const reactionMessage = data.message?.reactionMessage;
    if (!reactionMessage?.key) return null;

    const targetKey = reactionMessage.key;
    const remoteJid = targetKey.remoteJid ?? data.key?.remoteJid ?? '';

    return {
      id: {
        fromMe: data.key?.fromMe ?? false,
        remote: data.key?.remoteJid ?? '',
        id: data.key?.id ?? '',
        _serialized: `${data.key?.fromMe ? 'true' : 'false'}_${data.key?.remoteJid}_${data.key?.id}`,
      },
      orphan: 0,
      timestamp: Number(data.messageTimestamp) || Math.floor(Date.now() / 1000),
      reaction: reactionMessage.text ?? '',
      read: false,
      msgId: {
        fromMe: targetKey.fromMe ?? false,
        remote: remoteJid,
        id: targetKey.id ?? '',
        _serialized: `${targetKey.fromMe ? 'true' : 'false'}_${remoteJid}_${targetKey.id ?? ''}`,
      },
      // Quem reagiu. Em grupo vem em `participant`; numa conversa individual
      // esse campo não existe, e cair no `remoteJid` daria o número do contato
      // mesmo quando fomos nós que reagimos - as duas reações disputariam a
      // mesma chave no mapa. O `fromMe` é o que separa os dois lados.
      senderId: data.key?.fromMe
        ? 'nos'
        : (data.key?.participant ?? data.key?.remoteJid ?? remoteJid),
    } as Reaction;
  }

  /**
   * QR code e código de pareamento: a Evolution aninha os dois em
   * `data.qrcode`, e o pareamento só chega por aqui - a resposta síncrona do
   * `connect` tem um delay fixo de 2s do lado da Evolution
   * (`instance.controller.ts:connectToWhatsapp`) que nem sempre é suficiente
   * para o Baileys já ter chamado `requestPairingCode` internamente.
   */
  /** Recusa do código de pareamento (só o gateway Zapo informa). */
  static mapPairingError(data: EvolutionQrCodeData): 'limite' | 'erro' | null {
    return data?.qrcode?.pairingError ?? null;
  }

  static mapQrCode(data: EvolutionQrCodeData): { code: string | null; pairingCode: string | null } {
    return {
      code: data?.qrcode?.code ?? null,
      pairingCode: data?.qrcode?.pairingCode ?? null,
    };
  }

  /** Número do dono da sessão, apenas dígitos. */
  static extractPhoneFromWuid(wuid?: string): string | null {
    if (!wuid) return null;
    const digits = wuid.split('@')[0]?.replace(/\D/g, '');
    return digits || null;
  }

  /** Envelope da Evolution → envelope interno. */
  static toInternalPayload<T = unknown>(
    body: EvolutionWebhookBody,
    dataType: DataTypeWhatsapp,
    data: T,
  ): WhatsappWebhookPayload<T> {
    return { dataType, data, sessionId: body.instance };
  }

  // == Auxiliares ==

  /**
   * Resolve o tipo interno. Diferencia áudio de voz (`ptt`) e, quando o
   * `messageType` é desconhecido, cai em UNKNOWN em vez de deixar undefined -
   * o switch de `saveIncoming` não tem branch default.
   */
  static mapMessageType(
    messageType: string,
    message?: EvolutionMessageContent,
    marcadaViewOnce = false,
  ): MessageTypes {
    if (message?.audioMessage) {
      return message.audioMessage.ptt ? MessageTypes.VOICE : MessageTypes.AUDIO;
    }
    // Sem `message`, a marca `key.isViewOnce` é a única pista do Baileys.
    if (marcadaViewOnce || this.ehVisualizacaoUnica(message)) return MessageTypes.VIEW_ONCE;
    if (message?.contactsArrayMessage) return MessageTypes.CONTACT_CARD_MULTI;
    if (this.extractPix(message)) return MessageTypes.PAYMENT;

    return MESSAGE_TYPE_MAP[messageType] ?? MessageTypes.UNKNOWN;
  }

  /**
   * Status → ack. `fallback` cobre a divergência da Evolution: em `upsert`,
   * mensagem recebida sem status assume DELIVERY_ACK; em `update`, SERVER_ACK.
   */
  static mapStatusToAck(
    status: string | undefined,
    fromMe: boolean,
    fallback?: MessageAck,
  ): MessageAck {
    if (status && STATUS_ACK_MAP[status] !== undefined) {
      return STATUS_ACK_MAP[status];
    }
    if (fallback !== undefined) return fallback;
    return fromMe ? MessageAck.ACK_SERVER : MessageAck.ACK_DEVICE;
  }

  /**
   * Visualização única: o conteúdo vem embrulhado em `viewOnceMessage*`, ou já
   * desembrulhado com `viewOnce: true` na mídia. O conteúdo nunca é guardado -
   * a mídia some depois de vista, e só o aviso fica na conversa.
   */
  private static ehVisualizacaoUnica(message?: EvolutionMessageContent): boolean {
    if (!message || typeof message !== 'object') return false;
    const m = message as Record<string, unknown>;

    if (m.viewOnceMessage || m.viewOnceMessageV2 || m.viewOnceMessageV2Extension) return true;

    return ['imageMessage', 'videoMessage', 'audioMessage'].some(
      (tipo) => (m[tipo] as { viewOnce?: boolean } | undefined)?.viewOnce === true,
    );
  }

  /**
   * Pix do WhatsApp Business, que chega como `interactiveMessage` em dois
   * formatos: `payment_info` (compartilhar a chave) e `review_and_pay`
   * (cobrança, com valor e observação). Só o primeiro era lido e a cobrança
   * caía como `unknown`, um balão vazio. O conteúdo vira JSON (`merchant_name`,
   * `key`, `key_type`, `valor`, `referencia`, `observacao`, `cobranca`) para a
   * tela montar o cartão (a cobrança tem layout próprio, como no WhatsApp); `null` se a mensagem não for isso.
   */
  private static extractPix(message?: EvolutionMessageContent): {
    merchant_name: string | null;
    key: string;
    key_type: string | null;
    valor: number | null;
    referencia: string | null;
    observacao: string | null;
    cobranca: boolean;
  } | null {
    const botao = message?.interactiveMessage?.nativeFlowMessage?.buttons?.find(
      (b) => b.name === 'payment_info' || b.name === 'review_and_pay',
    );
    if (!botao?.buttonParamsJson) return null;

    try {
      const params = JSON.parse(botao.buttonParamsJson);
      const pix = params?.payment_settings?.find(
        (p: { type?: string }) => p.type === 'pix_static_code',
      )?.pix_static_code;
      if (!pix?.key) return null;

      const total = params?.total_amount;
      const valor = total?.value && total?.offset ? total.value / total.offset : null;

      return {
        merchant_name: pix.merchant_name ?? null,
        key: pix.key,
        key_type: pix.key_type ?? null,
        valor: valor || null,
        referencia: params?.reference_id ?? null,
        observacao: params?.additional_note || null,
        cobranca: botao.name === 'review_and_pay',
      };
    } catch {
      return null;
    }
  }

  /** Primeiro nó de mídia presente no conteúdo. */
  private static extractMediaContent(
    message?: EvolutionMessageContent,
  ): EvolutionMediaContent | null {
    if (!message) return null;

    for (const mediaKey of MEDIA_KEYS) {
      const content = message[mediaKey] as EvolutionMediaContent | undefined;
      if (content) return content;
    }
    return null;
  }

  /** ContextInfo pode vir no topo ou dentro do nó de mídia. */
  private static extractContextInfo(
    message?: EvolutionMessageContent,
  ): EvolutionContextInfo | undefined {
    const mediaContent = this.extractMediaContent(message);
    return (
      mediaContent?.contextInfo ??
      message?.listResponseMessage?.contextInfo ??
      message?.buttonsResponseMessage?.contextInfo ??
      message?.templateButtonReplyMessage?.contextInfo
    );
  }

  /**
   * Texto exibido da mensagem. A Evolution já normaliza `extendedTextMessage`
   * para `conversation`, então o texto vem sempre daí; mídia usa a legenda.
   */
  private static extractBody(
    message: EvolutionMessageContent | undefined,
    type: MessageTypes,
    mediaContent: EvolutionMediaContent | null,
  ): string {
    // Antes do `!message`: a visualização única chega justamente sem conteúdo.
    if (type === MessageTypes.VIEW_ONCE) {
      return 'Mensagem de visualização única. Abra o WhatsApp no celular para ver.';
    }
    if (!message) return '';

    if (message.conversation) return message.conversation;
    // A opção que o contato tocou: sem isto a resposta ficava vazia na conversa.
    const escolhida =
      message.listResponseMessage?.title ??
      message.buttonsResponseMessage?.selectedDisplayText ??
      message.templateButtonReplyMessage?.selectedDisplayText;
    if (escolhida) return escolhida;
    const pix = this.extractPix(message);
    if (pix) return JSON.stringify(pix);
    const comOpcoes = this.extractOpcoes(message);
    if (comOpcoes !== null) return comOpcoes;
    if (type === MessageTypes.CONTACT_CARD || type === MessageTypes.CONTACT_CARD_MULTI) {
      return JSON.stringify(this.extractVCards(message));
    }
    if (message.locationMessage) {
      // Primeira linha sempre as coordenadas (o front as lê dali para montar o
      // link do mapa); nome e endereço, quando o local é um lugar nomeado,
      // vêm nas linhas seguintes.
      const { degreesLatitude, degreesLongitude, name, address } = message.locationMessage;
      return conteudoDaLocalizacao(degreesLatitude, degreesLongitude, name, address);
    }
    if (message.speechToText) return message.speechToText;

    return mediaContent?.caption ?? '';
  }

  /**
   * Achata em texto as mensagens com opções clicáveis (template, botões e
   * lista), usadas por campanhas e bots.
   *
   * Elas chegavam com `content` vazio - a bolha aparecia em branco na conversa
   * - porque o texto não vem em `conversation`: cada uma o guarda no seu
   * próprio nó, e o `extractBody` não os conhecia.
   *
   * As opções viram uma lista com marcador porque aqui elas são só histórico:
   * o atendente não tem como clicar. Perdê-las deixaria a conversa
   * incompreensível quando o cliente respondesse - dá para ver a escolha, mas
   * não o que foi oferecido.
   *
   * Devolve `null` (e não string vazia) quando não é nenhum dos três, para o
   * `extractBody` seguir para os ramos seguintes.
   */
  private static extractOpcoes(message: EvolutionMessageContent): string | null {
    const partes: string[] = [];
    const opcoes: string[] = [];

    const template = message.templateMessage?.hydratedTemplate;
    const botoes = message.buttonsMessage;
    const lista = message.listMessage;

    if (template) {
      partes.push(
        template.hydratedTitleText,
        template.hydratedContentText,
        template.hydratedFooterText,
      );
      for (const botao of template.hydratedButtons ?? []) {
        // A ordem segue o Baileys: cada botão traz um dos três nós, nunca dois.
        const url = botao.urlButton;
        const ligar = botao.callButton;
        if (botao.quickReplyButton?.displayText) opcoes.push(botao.quickReplyButton.displayText);
        else if (url?.displayText)
          opcoes.push(url.url ? `${url.displayText} (${url.url})` : url.displayText);
        else if (ligar?.displayText)
          opcoes.push(
            ligar.phoneNumber ? `${ligar.displayText} (${ligar.phoneNumber})` : ligar.displayText,
          );
      }
    } else if (botoes) {
      partes.push(botoes.contentText, botoes.footerText);
      for (const botao of botoes.buttons ?? []) {
        if (botao.buttonText?.displayText) opcoes.push(botao.buttonText.displayText);
      }
    } else if (lista) {
      partes.push(lista.title, lista.description, lista.footerText);
      for (const secao of lista.sections ?? []) {
        for (const linha of secao.rows ?? []) {
          if (linha.title)
            opcoes.push(linha.description ? `${linha.title} - ${linha.description}` : linha.title);
        }
      }
    } else {
      return null;
    }

    const texto = partes.filter((parte) => parte?.trim()).join('\n\n');
    if (!opcoes.length) return texto;

    // O separador é o que distingue, na bolha, o que o remetente escreveu das
    // opções que ele ofereceu.
    return [texto, '───────────────', ...opcoes.map((opcao) => `▸ ${opcao}`)]
      .filter((linha) => linha)
      .join('\n');
  }

  private static extractQuotedBody(quoted: EvolutionMessageContent): string {
    if (quoted.conversation) return quoted.conversation;
    const media = this.extractMediaContent(quoted);
    return media?.caption ?? '';
  }

  private static extractVCards(message?: EvolutionMessageContent): string[] {
    if (message?.contactsArrayMessage?.contacts?.length) {
      return message.contactsArrayMessage.contacts
        .map((contact) => contact.vcard)
        .filter((vcard): vcard is string => Boolean(vcard));
    }
    if (message?.contactMessage?.vcard) {
      return [message.contactMessage.vcard];
    }
    return [];
  }
}
