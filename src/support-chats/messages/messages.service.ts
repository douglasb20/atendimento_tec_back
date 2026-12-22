import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { EntityManager, In, IsNull } from 'typeorm';

import { MessageAck, MessageData, MessageTypes, MessageWithLastMessage, Reaction } from '@/@types';
import { Channels } from '@/channels/entities/channels.entity';
import { StorageService } from '@/storage/storage.service';
import { WhatsappService } from '@/whatsapp/whatsapp.service';
import { RedisCacheRepository } from '@/redis-cache/redis-cache.repository';

import { getExtension, toMMSS } from '@/Utils';
import { SupportChats } from '../entities/support-chats.entity';
import { SupportChatMessages } from './entities/support-chat-messages.entity';
import { MessagesRepository } from './messages.repository';

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  /**
   * Validade da reserva de envio, em segundos. Cobre a janela entre o envio e
   * o webhook - na prática, segundos. Passado esse tempo, a linha provisória
   * já está gravada e assume o papel.
   */
  private static readonly TTL_RESERVA_ENVIO = 120;
  constructor(
    private readonly redisCacheRepository: RedisCacheRepository,
    private readonly messagesRepository: MessagesRepository,
    private readonly whatsappService: WhatsappService,
    private readonly storageService: StorageService,
  ) {}

  async saveIncoming(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    let savedMessage: MessageWithLastMessage;
    switch (messagePayload.type) {
      case MessageTypes.TEXT:
      // Chave Pix: o conteúdo é o JSON da chave, que a tela transforma em cartão.
      case MessageTypes.PAYMENT:
      // Visualização única: só o aviso (texto) é gravado.
      case MessageTypes.VIEW_ONCE:
        savedMessage = await this.processTextMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.IMAGE:
        savedMessage = await this.processImageMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.STICKER:
        savedMessage = await this.processStickerMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.VOICE:
        savedMessage = await this.processVoiceMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.LOCATION:
        savedMessage = await this.processLocationMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.AUDIO:
        // Áudio que não é mensagem de voz (`ptt: false`): arquivo de áudio ou
        // voz encaminhada. Sem este caso caía no default e era gravado como
        // texto vazio, sem a mídia.
        savedMessage = await this.processAudioMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.VIDEO:
        savedMessage = await this.processVideoMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.DOCUMENT:
        savedMessage = await this.processDocumentMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      case MessageTypes.CONTACT_CARD:
      case MessageTypes.CONTACT_CARD_MULTI:
        savedMessage = await this.processContactCardMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
      default:
        // Tipos sem tratamento próprio (enquete, localização, template...) são
        // gravados como texto para não perder a mensagem nem interromper a fila.
        this.logger.warn(
          `Tipo de mensagem sem tratamento específico: ${messagePayload.type}. Persistindo como texto.`,
        );
        savedMessage = await this.processTextMessage(
          channel,
          support_chat,
          messagePayload,
          manager,
        );
        break;
    }

    delete savedMessage.raw_payload;
    return savedMessage;
  }

  /**
   * Atualiza o ack pela chave da mensagem.
   *
   * A busca é só pelo `message_id` (UNIQUE) de propósito: o ack da Evolution
   * chega com `remoteJid` em formato `@lid`, que não bate com o `remote_jid` do
   * contato, então localizar a conversa pelo JID falharia.
   *
   * O ack **só avança**. A Evolution entrega os eventos fora de ordem (um
   * SERVER_ACK pode chegar depois do READ do mesmo envio), e gravar o último
   * que chega faria a mensagem regredir de "lido" para "enviado" na tela.
   */
  async saveMessageAck(
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const messageToUpdate = await this.messagesRepository.findOneByMessageId(messagePayload.id.id);

    if (!messageToUpdate) {
      this.logger.warn(`Mensagem não encontrada para message_id: ${messagePayload.id.id}`);
      return null;
    }

    const ackAtual = messageToUpdate.ack ?? 0;
    const ackNovo = messagePayload.ack;

    // ACK_ERROR (-1) é exceção: sinaliza falha no envio e vale mesmo depois de
    // um status positivo.
    const regride = ackNovo <= ackAtual && ackNovo !== MessageAck.ACK_ERROR;

    if (regride) {
      this.logger.debug(
        `Ack ignorado para ${messagePayload.id.id}: ${ackNovo} não supera o atual ${ackAtual}.`,
      );
      return null;
    }

    const updatedMessage = this.messagesRepository.create({
      ...messageToUpdate,
      ack: ackNovo,
    });

    await manager.update(SupportChatMessages, updatedMessage.id, { ack: ackNovo });

    return updatedMessage;
  }

  /**
   * Registra a reação de uma pessoa, preservando as das demais.
   *
   * Cada participante tem **uma** reação, que pode trocar ou remover - por isso
   * o mapa é indexado por quem reagiu. Emoji vazio no payload significa que a
   * pessoa desfez a reação, e a chave dela sai do mapa.
   */
  async saveMessageReaction(
    support_chat_id: number,
    reactionPayload: Reaction,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const messageToUpdate = await this.messagesRepository.findOneBySupportChatIdAndMessageId(
      support_chat_id,
      reactionPayload.msgId.id,
    );

    const autor = reactionPayload.senderId || 'desconhecido';
    const emoji = reactionPayload.reaction;

    const reacoes = { ...(messageToUpdate?.reaction ?? {}) };

    if (emoji) {
      reacoes[autor] = emoji;
    } else {
      delete reacoes[autor];
    }

    const updatedMessage = this.messagesRepository.create({
      ...messageToUpdate,
      reaction: reacoes,
      has_reaction: Object.keys(reacoes).length > 0,
    });

    return this.saveMessage(updatedMessage, manager, null, false, true);
  }

  async saveMessageEdited(
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ) {
    const messageToUpdate = await this.messagesRepository.findOneBySupportChatIdAndMessageId(
      support_chat.id,
      messagePayload.id.id,
    );

    const updatedMessage = this.messagesRepository.create({
      ...messageToUpdate,
      content: messagePayload.body || '',
      is_edited: true,
    });

    return this.saveMessage(
      updatedMessage,
      manager,
      support_chat.last_message_id === updatedMessage.message_id ? support_chat : null,
    );
  }

  async saveMessageRevokeEveryone(
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const messageToUpdate = await this.messagesRepository.findOneBySupportChatIdAndMessageId(
      support_chat.id,
      messagePayload.protocolMessageKey.id,
    );

    // O conteúdo e o tipo originais ficam gravados - `is_deleted` é quem
    // decide se aparecem na tela (ajuste global
    // `mostrar_conteudo_mensagem_apagada`) e quem marca a prévia da conversa
    // como "apagada" (`saveMessage` resolve o `lastMessage.type` a partir
    // dele, não do `type` bruto). Antes o texto/mídia eram descartados aqui
    // mesmo, sem essa opção, e o `type` virava `REVOKED` incondicionalmente.
    const updatedMessage = this.messagesRepository.create({
      ...messageToUpdate,
      is_deleted: true,
    });

    return this.saveMessage(
      updatedMessage,
      manager,
      support_chat.last_message_id === updatedMessage.message_id ? support_chat : null,
    );
  }

  async processTextMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const existingCachedMessage = await this.redisCacheRepository.get(
      `message:messageId:${messagePayload.id.id}`,
    );
    if (existingCachedMessage) {
      this.logger.log('Message already processed, skipping save.');
    }
    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);
    const messageToSave = this.messagesRepository.create(formatatedMessage);

    return await this.saveMessage(messageToSave, manager, support_chat);
  }

  async processImageMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    try {
      this.logger.log('Processing image message...');

      const key = `chat/images/${randomUUID()}`;
      const { presignedUrl, mimeType, mediaSize, keyWithExtension, fileName } =
      await this.processUploadMedia(
        channel.session_id,
        messagePayload.id.remote,
        messagePayload.id.id,
        key,
      );

      this.logger.log('Finished upload media message...');

      const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

      const messageToSave = this.messagesRepository.create({
        ...formatatedMessage,
        has_media: messagePayload.hasMedia,
        media_url: keyWithExtension,
        media_type: mimeType,
        media_size: mediaSize,
        // Sem isto o documento recebido chega sem nome, e a bolha mostra
        // "Documento" - o download também sairia com o uuid da key.
        file_name: fileName,
      });

      const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
      savedMessage.media_url = presignedUrl;

      return savedMessage;
    } catch (err) {
      this.logger.error('Erro ao processar mensagem de imagem:', err);
      throw err;
    }
  }

  async processStickerMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    this.logger.log('Processing sticker message...');

    const key = `chat/images/${randomUUID()}`;
    const { presignedUrl, mimeType, mediaSize, keyWithExtension, fileName } =
      await this.processUploadMedia(
      channel.session_id,
      messagePayload.id.remote,
      messagePayload.id.id,
      key,
    );

    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);
    const audio = messagePayload.stickerComAudio
      ? await this.baixarAudioDaFigurinha(channel.session_id, messagePayload.id.remote, messagePayload.id.id)
      : null;

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      has_media: messagePayload.hasMedia,
      media_url: keyWithExtension,
      media_type: mimeType,
      media_size: mediaSize,
      file_name: fileName,
      ...(audio && { sticker_audio_url: audio }),
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    savedMessage.media_url = presignedUrl;
    if (savedMessage.sticker_audio_url) savedMessage.sticker_audio_url = this.storageService.getPublicUrl(savedMessage.sticker_audio_url);
    return savedMessage;
  }

  /**
   * O som da figurinha com áudio, no storage; `null` se falhar. A figurinha
   * vale sem o som, então a falha não derruba a mensagem. Só aceita áudio: a
   * Evolution ignora o pedido da parte e devolveria a própria figurinha.
   */
  private async baixarAudioDaFigurinha(sessionId: string, chatId: string, messageId: string): Promise<string | null> {
    try {
      const audio = await this.whatsappService.downloadMedia(sessionId, messageId, chatId, 'audio');
      if (!audio?.mimetype?.startsWith('audio/')) return null;
      const key = `chat/audios/${randomUUID()}.ogg`;
      await this.storageService.uploadFileBase64(audio.data, key, audio.mimetype);
      return key;
    } catch (erro) {
      this.logger.warn(`Som da figurinha ${messageId} não baixado: ${(erro as Error).message}`);
      return null;
    }
  }

  /**
   * Localização: o conteúdo é texto ("lat,lng" + nome/endereço), e a miniatura
   * do mapa que o próprio WhatsApp envia (`jpegThumbnail`, já no payload - não
   * há download) vai para o storage, como o WhatsApp oficial mostra. Sem
   * miniatura, ou se o envio falhar, a mensagem segue só como texto.
   */
  async processLocationMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);
    let midia: { media_url: string; media_type: string; media_size: number } | null = null;

    try {
      const bruto = (
        messagePayload.rawData as {
          message?: { locationMessage?: { jpegThumbnail?: unknown } };
        }
      )?.message?.locationMessage?.jpegThumbnail;

      // O Buffer chega serializado: `{ "0": 255, "1": 216, ... }` (ou base64).
      const miniatura =
        typeof bruto === 'string'
          ? Buffer.from(bruto, 'base64')
          : bruto && typeof bruto === 'object'
            ? Buffer.from(Object.values(bruto as Record<string, number>))
            : null;

      if (miniatura?.length) {
        const key = `chat/locations/${randomUUID()}.jpg`;
        await this.storageService.uploadBuffer(miniatura, key, 'image/jpeg');
        midia = { media_url: key, media_type: 'image/jpeg', media_size: miniatura.length };
      }
    } catch (err) {
      this.logger.warn(`Miniatura da localização não gravada: ${err.message}`);
    }

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      ...(midia && { has_media: true, ...midia }),
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    if (midia) savedMessage.media_url = this.storageService.getPublicUrl(midia.media_url);
    return savedMessage;
  }

  /** Áudio comum/encaminhado: mesmo fluxo da voz, mas com nome de arquivo, que
   * a bolha exibe quando existe. */
  async processAudioMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    this.logger.log('Processing audio message...');

    const key = `chat/audios/${randomUUID()}`;
    const { presignedUrl, mimeType, mediaSize, keyWithExtension, fileName } =
      await this.processUploadMedia(
        channel.session_id,
        messagePayload.id.remote,
        messagePayload.id.id,
        key,
      );

    messagePayload.body = toMMSS(messagePayload.duration || 0);
    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      has_media: messagePayload.hasMedia,
      media_url: keyWithExtension,
      media_type: mimeType.split(';')[0],
      media_size: mediaSize,
      file_name: fileName,
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    savedMessage.media_url = presignedUrl;
    return savedMessage;
  }

  async processVoiceMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    this.logger.log('Processing voice message...');

    const key = `chat/voices/${randomUUID()}`;
    // Sem `fileName`: áudio de voz é gravado no microfone, não tem nome.
    const { presignedUrl, mimeType, mediaSize, keyWithExtension } = await this.processUploadMedia(
      channel.session_id,
      messagePayload.id.remote,
      messagePayload.id.id,
      key,
    );

    messagePayload.body = toMMSS(messagePayload.duration || 0);
    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      has_media: messagePayload.hasMedia,
      media_url: keyWithExtension,
      media_type: mimeType.split(';')[0],
      media_size: mediaSize,
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    savedMessage.media_url = presignedUrl;
    return savedMessage;
  }

  async processVideoMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    this.logger.log('Processing video message...');

    const key = `chat/videos/${randomUUID()}`;
    const { presignedUrl, mimeType, mediaSize, keyWithExtension, fileName } =
      await this.processUploadMedia(
      channel.session_id,
      messagePayload.id.remote,
      messagePayload.id.id,
      key,
    );

    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      has_media: messagePayload.hasMedia,
      media_url: keyWithExtension,
      media_type: mimeType,
      media_size: mediaSize,
      file_name: fileName,
      is_gif: messagePayload.isGif,
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    savedMessage.media_url = presignedUrl;
    return savedMessage;
  }

  async processDocumentMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    this.logger.log('Processing document message...');

    const key = `chat/documents/${randomUUID()}`;
    const { presignedUrl, mimeType, mediaSize, keyWithExtension, fileName } =
      await this.processUploadMedia(
      channel.session_id,
      messagePayload.id.remote,
      messagePayload.id.id,
      key,
    );

    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

    const messageToSave = this.messagesRepository.create({
      ...formatatedMessage,
      has_media: messagePayload.hasMedia,
      media_url: keyWithExtension,
      media_type: mimeType,
      media_size: mediaSize,
      file_name: fileName,
    });

    const savedMessage = await this.saveMessage(messageToSave, manager, support_chat);
    savedMessage.media_url = presignedUrl;
    return savedMessage;
  }

  async processContactCardMessage(
    channel: Channels,
    support_chat: SupportChats,
    messagePayload: MessageData,
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    messagePayload.body = JSON.stringify(messagePayload.vCards);
    messagePayload.type =
      messagePayload.vCards.length > 1
        ? MessageTypes.CONTACT_CARD_MULTI
        : MessageTypes.CONTACT_CARD;
    const formatatedMessage = this.formatateMessageContent(messagePayload, channel, support_chat);

    const messageToSave = this.messagesRepository.create(formatatedMessage);

    return await this.saveMessage(messageToSave, manager, support_chat);
  }

  /** Busca pela chave do provider, que tem constraint UNIQUE. */
  async findByMessageId(messageId: string): Promise<SupportChatMessages | null> {
    return this.messagesRepository.findOneByMessageId(messageId);
  }

  /**
   * Marca mensagens como ocultas do portal ("apagar para mim").
   *
   * O `support_chat_id` entra no filtro para uma conversa não ocultar mensagem
   * de outra; e `hidden_at IS NULL` deixa a operação idempotente, preservando o
   * instante da primeira ocultação.
   */
  async ocultar(supportChatId: number, messageIds: string[]): Promise<number> {
    const resultado = await this.messagesRepository.update(
      {
        support_chat_id: supportChatId,
        message_id: In(messageIds),
        hidden_at: IsNull(),
      },
      {
        hidden_at: new Date(),
        // Mesmo tratamento da revogação: a mensagem continua na conversa como
        // marcador, mas sem o texto nem a mídia. O que o front recebe já não
        // traz o conteúdo original.
        content: '',
        media_url: null,
        has_media: false,
      },
    );

    return resultado.affected ?? 0;
  }

  /**
   * Grava a mensagem no instante do envio, antes da confirmação do provider.
   *
   * Duas razões: a mensagem existe no histórico mesmo que o webhook se perca, e
   * o `datetime` marca a posição definitiva na conversa - um vídeo grande, cujo
   * webhook demora, não pula para baixo dos textos enviados depois dele.
   *
   * Os campos que só o WhatsApp conhece ficam vazios; o webhook os completa.
   */
  async saveOutgoing(
    dados: {
      messageId: string;
      channel: Channels;
      supportChat: SupportChats;
      to: string;
      content: string;
      type: MessageTypes;
      mediaUrl?: string;
      mediaType?: string;
      /** Nome original do arquivo - é o que identifica o documento na conversa. */
      fileName?: string;
      /** Tamanho do arquivo no bucket, lido no envio. */
      mediaSize?: number | null;
      quotedMsgId?: string;
      sentAt?: Date;
      /** Gerada pelo sistema (saudação, despedida, aviso), não digitada pelo
       * atendente. Default `false`: a maior parte do que passa por aqui é
       * resposta manual no suporte. */
      isAutomatic?: boolean;
      /** Enviada pelo sistema e nunca exibida (rejeição de chamada). Marcada
       * já na gravação, e não num update depois: o eco do webhook chega em
       * milissegundos e a tela receberia a bolha antes da marca existir. */
      isSystemHidden?: boolean;
      /** Onda do áudio, calculada pelo gateway na conversão. */
      waveform?: number[];
    },
    manager: EntityManager,
  ): Promise<MessageWithLastMessage> {
    const message = this.messagesRepository.create({
      message_id: dados.messageId,
      support_chat_id: dados.supportChat.id,
      channel_id: dados.channel.id,
      datetime: dados.sentAt ?? new Date(),
      ack: MessageAck.ACK_PENDING,
      type: dados.type,
      from_me: true,
      is_automatic: dados.isAutomatic ?? false,
      is_system_hidden: dados.isSystemHidden ?? false,
      content: dados.content ?? '',
      has_media: Boolean(dados.mediaUrl),
      media_url: dados.mediaUrl ?? null,
      media_type: dados.mediaType ?? null,
      file_name: dados.fileName ?? null,
      // Só quando veio: ausente não apaga o tamanho que o eco já tenha gravado.
      ...(dados.mediaSize != null && { media_size: dados.mediaSize }),
      // Só quando veio: no merge com o eco já gravado, ausente não apaga a onda dele.
      ...(dados.waveform?.length && { waveform: dados.waveform }),
      has_quoted: Boolean(dados.quotedMsgId),
      quoted_msg_id: dados.quotedMsgId ?? null,
      from: dados.channel.phone_number ?? '',
      to: dados.to,
      device_type: null,
      is_deleted: false,
      is_edited: false,
      raw_payload: '{}',
    } as Partial<SupportChatMessages>);

    // `ehEnvioNosso: true` - este é o único caminho que sabe a conversa certa
    // com certeza, resolvida no momento da ação; protege contra o eco tardio
    // dessa mesma mensagem reabrindo/reatribuindo a conversa depois.
    return this.saveMessage(message, manager, dados.supportChat, true);
  }

  /** TTL do lock de escrita por `message_id`, em milissegundos - cobre
   * folgadamente a janela real (webhook do eco e HTTP de envio resolvem em
   * milissegundos a baixo segundo), sem prender a chave por muito tempo se
   * algo falhar no meio. */
  private static readonly LOCK_SAVE_MESSAGE_TTL_MS = 5000;

  async saveMessage(
    message: SupportChatMessages,
    manager: EntityManager,
    support_chat: SupportChats = null,
    /**
     * `true` só quando quem chama é `saveOutgoing` - o único caminho que
     * resolve a conversa no momento exato da ação do atendente (ou do
     * sistema, ex. despedida automática), sem depender do webhook. O eco
     * dessa mesma mensagem, vindo pela fila, processa de forma totalmente
     * assíncrona - pode chegar segundos depois, inclusive após a conversa
     * original já ter sido finalizada, e reabriria uma conversa nova via
     * `onMessageCreate`. Sem esta distinção, o merge abaixo deixa "quem grava
     * por último" decidir a conversa, e o eco tardio pode sobrescrever uma
     * mensagem já corretamente gravada pelo envio - já aconteceu de verdade
     * com a despedida automática.
     */
    ehEnvioNosso: boolean = false,
    /**
     * `true` só no handler de reação, que monta o mapa completo. Ali um mapa
     * vazio é a remoção da última reação, e não pode ser trocado pelo antigo.
     */
    reacoesCompletas: boolean = false,
  ): Promise<MessageWithLastMessage> {
    // O envio pelo portal (`saveOutgoing`) e o eco do próprio envio, que volta
    // pelo webhook (`saveIncoming`), gravam o MESMO `message_id` em transações
    // concorrentes e independentes - sem coordenação, o merge abaixo roda duas
    // vezes ao mesmo tempo, e quem commita por último decide o resultado
    // (inclusive `support_chat_id`, quando as duas gravações discordam de qual
    // é a conversa certa). Já causou mensagem de despedida gravada na
    // conversa nova aberta pelo eco, em vez da que estava sendo finalizada.
    // O lock serializa as duas: quem chega depois espera a linha da primeira
    // já commitada, e o merge passa a ver o `existente` de verdade. Sem
    // `message_id` (não deveria ocorrer) não há com que colidir - segue sem
    // lock. Redis fora do ar: segue sem lock também (fail-open, mesmo
    // espírito da reserva de mídia) - preferível ao envio inteiro falhar por
    // causa de uma proteção de corrida.
    const lockKey = message.message_id ? `lock:save-message:${message.message_id}` : null;
    const token = lockKey ? await this.adquireLockComRetry(lockKey) : null;

    try {
      const existente = message.message_id
        ? await this.messagesRepository.findOneByMessageId(message.message_id)
        : null;

      if (existente) {
        // O `datetime` da linha provisória é o instante do envio, que define a
        // posição na conversa; o do webhook chega depois e reordenaria a lista.
        message = { ...existente, ...message, id: existente.id, datetime: existente.datetime };

        // A conversa só pode mudar quando quem está gravando É o envio direto
        // (sabe com certeza a conversa certa); o eco tardio nunca redecide a
        // conversa de uma mensagem que já existe - preserva o que já estava
        // gravado, seja porque o envio já passou por aqui antes, seja porque
        // outro eco (igualmente incerto) já tinha gravado.
        if (!ehEnvioNosso) {
          message.support_chat_id = existente.support_chat_id;
        }

        // O webhook não traz o nome nem o tamanho do arquivo que nós enviamos -
        // sem isto, o espalhamento acima sobrescreveria com null o que a linha
        // provisória guardou, e o documento voltaria a aparecer sem nome.
        // Mensagem que o sistema escondeu (rejeição de chamada) continua
        // escondida: o eco do webhook não carrega essa marca, que é nossa.
        message.is_system_hidden ||= existente.is_system_hidden;
        message.file_name ??= existente.file_name;
        message.media_size ||= existente.media_size;

        // Reações não vêm nos eventos de mensagem: um `messages.update` traria o
        // mapa vazio e apagaria o que as pessoas já reagiram. Só o handler de
        // reação mexe nelas, e ele monta o mapa completo.
        //
        // A exceção é o próprio handler de reação: sem ela, remover a última
        // reação nunca saía da tela, porque o mapa vazio era trocado pelo antigo.
        if (
          !reacoesCompletas &&
          (!message.reaction || Object.keys(message.reaction).length === 0)
        ) {
          message.reaction = existente.reaction ?? {};
          message.has_reaction = existente.has_reaction;
        }
      }

      const savedMessage = await manager.save(SupportChatMessages, message);
      const savedMessageWithLastMessage: MessageWithLastMessage = {
        ...savedMessage,
        lastMessage: null,
      };

      // `support_chat` é a conversa que o CHAMADOR resolveu antes de saber se
      // isto é eco tardio - `!ehEnvioNosso` pode ter corrigido
      // `support_chat_id` para outra conversa acima. Comparar contra o valor
      // final salvo evita que quem chama atualize a prévia (`last_message`)
      // da conversa errada: já aconteceu de verdade com a despedida
      // automática, cuja prévia foi parar na conversa nova que o eco abriu
      // por engano, em vez da que realmente recebeu a mensagem.
      if (support_chat && String(support_chat.id) === String(savedMessage.support_chat_id)) {
        savedMessageWithLastMessage.lastMessage = {
          id: savedMessage.message_id,
          // `is_deleted` decide a prévia, não o `type` bruto: a mensagem
          // mantém o tipo original (imagem, áudio etc) para a bolha individual
          // saber como renderizar o conteúdo quando o ajuste global mostra;
          // a prévia da lista só precisa saber "apagada ou não".
          type: savedMessage.is_deleted ? MessageTypes.REVOKED : savedMessage.type,
          content: savedMessage.content,
        };
      }

      if (savedMessage.has_media && savedMessage.media_url) {
        savedMessageWithLastMessage.media_url = this.storageService.getPublicUrl(
          savedMessage.media_url,
        );
      }

      return savedMessageWithLastMessage;
    } finally {
      if (lockKey && token) await this.redisCacheRepository.unlock(lockKey, token);
    }
  }

  /**
   * Até 3 tentativas com pequeno backoff antes de desistir do lock. Não é
   * fatal não conseguir: significa que a outra transação está processando o
   * mesmíssimo `message_id` agora, então seguir sem lock aqui na pior das
   * hipóteses volta a ter a corrida original - melhor que travar o envio.
   */
  private async adquireLockComRetry(lockKey: string): Promise<string | null> {
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      try {
        const token = await this.redisCacheRepository.lock(
          lockKey,
          MessagesService.LOCK_SAVE_MESSAGE_TTL_MS,
        );
        if (token) return token;
      } catch (err) {
        this.logger.warn(`Lock de mensagem indisponível, seguindo sem ele: ${err.message}`);
        return null;
      }

      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    return null;
  }

  /**
   * Resolve as URLs de mídia das mensagens do chat.
   *
   * Com o bucket público a URL é permanente: não há assinatura por mensagem nem
   * cache a manter (antes era uma URL assinada por item, cacheada no Redis com
   * validade menor que a da assinatura).
   */
  /**
   * Converte a key de mídia na URL pública de uma mensagem só.
   *
   * As colunas guardam a **key**, não a URL - a leitura HTTP já traduz isso no
   * `getUrlForMessageMedia`, mas o que sai pelo WebSocket vinha cru, e o front
   * recebia `chat/media/xxx.jpeg` como se fosse endereço. A imagem só aparecia
   * ao recarregar a página, quando o caminho HTTP refazia a URL.
   */
  comUrlPublica<T extends { has_media?: boolean; media_url?: string; sticker_audio_url?: string | null }>(message: T): T {
    if (!message?.has_media || !message.media_url) return message;

    return {
      ...message,
      media_url: this.storageService.getPublicUrl(message.media_url),
      ...(message.sticker_audio_url && { sticker_audio_url: this.storageService.getPublicUrl(message.sticker_audio_url) }),
    };
  }

  getUrlForMessageMedia(supportChatMessages: SupportChats): SupportChats {
    const messagesWithUrls = supportChatMessages.supportChatMessages.map((message) => {
      if (message.has_media && message.media_url) {
        return {
          ...message,
          media_url: this.storageService.getPublicUrl(message.media_url),
          ...(message.sticker_audio_url && { sticker_audio_url: this.storageService.getPublicUrl(message.sticker_audio_url) }),
        };
      }
      return message;
    });

    return {
      ...supportChatMessages,
      supportChatMessages: messagesWithUrls,
    };
  }

  /**
   * Reserva de envio: registra que a mídia de `messageId` já está no storage,
   * para o webhook não baixá-la de volta.
   *
   * Gravada antes da chamada ao provider justamente porque o webhook chega
   * junto com a resposta dele. O TTL curto basta: ou o webhook chega em
   * segundos, ou a linha no banco já assumiu o papel.
   */
  async reservaEnvioComMidia(
    messageId: string,
    dados: { mediaKey: string; mimetype?: string; mediaSize?: number },
  ): Promise<void> {
    await this.redisCacheRepository.set(
      `envioComMidia:${messageId}`,
      JSON.stringify(dados),
      MessagesService.TTL_RESERVA_ENVIO,
    );
  }

  /** Lê a reserva; um Redis indisponível apenas devolve ao caminho do banco. */
  private async consultaReservaEnvio(
    messageId: string,
  ): Promise<{ mediaKey: string; mimetype?: string; mediaSize?: number } | null> {
    try {
      const bruto = await this.redisCacheRepository.get(`envioComMidia:${messageId}`);
      return bruto ? JSON.parse(bruto as string) : null;
    } catch {
      return null;
    }
  }

  /** A linha provisória, quando o `registraEnvio` chegou antes do webhook. */
  private async buscaMediaJaNoStorage(
    messageId: string,
  ): Promise<{ mediaKey: string; mimetype?: string; mediaSize?: number } | null> {
    const existente = await this.messagesRepository.findOneByMessageId(messageId);
    if (!existente?.media_url) return null;

    return {
      mediaKey: existente.media_url,
      mimetype: existente.media_type ?? '',
      mediaSize: Number(existente.media_size) || 0,
    };
  }

  /** Mensagens do contato ainda não marcadas como lidas no WhatsApp. */
  async buscaNaoLidasParaMarcar(support_chat_id: number) {
    return this.messagesRepository.findNaoLidasParaMarcar(support_chat_id);
  }

  async processUploadMedia(
    sessionId: string,
    chatId: string,
    messageId: string,
    key: string,
  ): Promise<{
    presignedUrl: string;
    mimeType: string;
    mediaSize: number;
    keyWithExtension: string;
    /** Nome original do arquivo; `null` quando não há o que atualizar. */
    fileName: string | null;
  }> {
    // Mídia que nós mesmos enviamos já está no storage: baixá-la de volta do
    // provider seria trabalho perdido - e falha, porque a mensagem enviada não
    // tem o conteúdo lá para servir.
    //
    // A reserva no Redis é consultada antes da linha do banco de propósito: a
    // Evolution dispara o webhook no mesmo instante em que responde ao envio,
    // e chega a vencer a gravação da linha provisória. Com um arquivo pequeno
    // a corrida é perdida quase sempre. A reserva é gravada **antes** da
    // chamada ao provider, então já está lá quando o webhook consulta.
    const reservado = await this.consultaReservaEnvio(messageId);
    const jaNoStorage = reservado ?? (await this.buscaMediaJaNoStorage(messageId));

    if (jaNoStorage) {
      this.logger.log('Mídia já no storage (envio nosso); download dispensado.');
      return {
        presignedUrl: this.storageService.getPublicUrl(jaNoStorage.mediaKey),
        mimeType: jaNoStorage.mimetype ?? '',
        mediaSize: jaNoStorage.mediaSize ?? 0,
        keyWithExtension: jaNoStorage.mediaKey,
        // Envio nosso: o nome já foi gravado no `registraEnvio`, e a reserva
        // não o carrega. `null` aqui significa "não mexer".
        fileName: null as string | null,
      };
    }

    this.logger.log('Processing upload media message...');
    const messageMedia = await this.whatsappService.downloadMedia(sessionId, messageId, chatId);

    // A extensão sai do nome original quando há um: derivá-la do mimetype
    // renomeia o arquivo sem necessidade (`text/markdown` vira `.markdown`,
    // mas o contato enviou `.md`), e é esse nome que o atendente reconhece.
    const extensaoDoNome = messageMedia.filename?.includes('.')
      ? messageMedia.filename.split('.').pop()
      : null;
    const keyWithExtension =
      key + '.' + (extensaoDoNome || getExtension(messageMedia.mimetype));

    await this.storageService.uploadFileBase64(
      messageMedia.data,
      keyWithExtension,
      messageMedia.mimetype,
    );

    return {
      presignedUrl: this.storageService.getPublicUrl(keyWithExtension),
      mimeType: messageMedia.mimetype,
      mediaSize: messageMedia?.filesize || 0,
      keyWithExtension,
      // O provider informa o nome original; sem ele a bolha mostraria só
      // "Documento", e o download salvaria com o uuid da key.
      fileName: messageMedia.filename ?? null,
    };
  }

  formatateMessageContent(
    messagePayload: MessageData,
    channel: Channels,
    support_chat: SupportChats,
  ) {
    const formatatedMessage = {
      support_chat_id: support_chat.id,
      channel_id: channel.id,
      message_id: messagePayload.id.id,
      datetime: new Date(messagePayload.timestamp * 1000),
      ack: messagePayload.ack,
      type: messagePayload.type,
      from_me: messagePayload.fromMe,
      content: messagePayload.body,
      from: messagePayload.from,
      to: messagePayload.to,
      device_type: messagePayload.deviceType ?? null,
      has_quoted: messagePayload.hasQuotedMsg,
      is_forwarded: Boolean(messagePayload.isForwarded),
      quoted_msg_id: messagePayload.hasQuotedMsg
        ? (messagePayload._data?.quotedStanzaID ?? null)
        : null,
      // O provider pode informar a mensagem citada sem enviar o conteúdo dela.
      quoted_msg: messagePayload.hasQuotedMsg
        ? (messagePayload._data?.quotedMsg?.body ?? null)
        : null,
      // Só quando veio: no merge com a linha já gravada, ausente não apaga a
      // onda que o envio registrou.
      ...(messagePayload.waveform?.length && { waveform: messagePayload.waveform }),
      raw_payload: JSON.stringify(messagePayload),
    };

    return formatatedMessage;
  }
}
