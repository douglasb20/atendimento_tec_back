import { MessageMedia } from '@types';

/**
 * Contrato que todo provider de WhatsApp deve cumprir.
 *
 * O vocabulário aqui é do domínio da aplicação, não de nenhum provider
 * específico: quem implementa traduz para os endpoints e formatos próprios.
 * Hoje há uma implementação (Evolution API); a API oficial da Meta entra
 * futuramente sem alterar nada acima desta camada.
 */
export interface WhatsappProvider {
  /** Nome do provider, para distinguir qual implementação está por trás. */
  readonly slug: string;

  /**
   * Verifica se a integração está utilizável: endereço alcançável e credencial
   * aceita. Não envolve sessão nenhuma - serve à tela de cadastro, para o erro
   * aparecer ali e não horas depois, quando um canal falha ao conectar.
   */
  testarConexao(): Promise<ProviderTesteConexao>;

  /**
   * Garante que a sessão exista e esteja conectando/conectada.
   * Cria a sessão no provider quando ainda não existe.
   *
   * `number`, quando informado, pede o código de pareamento (conectar por
   * telefone, sem QR) em vez do QR code - a Evolution repassa ao Baileys,
   * que gera o par QR/pairing code conforme o parâmetro está presente.
   */
  requestConnection(
    session: ProviderSessionRef,
    number?: string,
  ): Promise<ProviderConnectionResult>;

  /**
   * Aplica no provider as preferências do canal que ele precisa conhecer -
   * hoje só a rejeição automática de chamadas.
   *
   * Reenvia também a assinatura de eventos do webhook: a lista só é enviada
   * no `/instance/create`, então instância criada antes de um evento novo
   * entrar na lista nunca o receberia (ver `SUBSCRIBED_EVENTS`).
   *
   * ⚠️ A mensagem de rejeição **não** vai para o provider: quem a envia é o
   * back, para gravá-la oculta e manter a conversa limpa.
   */
  aplicarPreferencias(
    session: ProviderSessionRef,
    preferencias: ProviderPreferenciasCanal,
  ): Promise<void>;

  /**
   * Traduz um `@lid` para o JID com telefone (`...@s.whatsapp.net`).
   *
   * O `@lid` é o identificador de privacidade do WhatsApp e **não** carrega o
   * número: os dígitos dele pertencem a outro espaço de numeração. Alguns
   * eventos (a chamada, por exemplo) chegam só com ele, e sem esta tradução
   * não há como achar o contato. `null` quando o provider não souber.
   */
  resolveLid(session: ProviderSessionRef, lid: string): Promise<string | null>;

  /** Devolve o QR code corrente, ou null quando já conectado. */
  requestQrCode(session: ProviderSessionRef): Promise<string | null>;

  /** Encerra a sessão sem apagá-la no provider. */
  /**
   * Encerra a sessão no provider.
   *
   * Devolve `jaEstavaSemConexao: true` quando não havia o que encerrar - o
   * socket já tinha caído por fora (aparelho removido no celular, pareamento
   * derrubado). O pedido se cumpre do mesmo jeito, mas quem chama precisa
   * saber: nesse caso o provider **não** emite o evento de desconexão, e o
   * status do canal ficaria desatualizado.
   */
  requestDisconnection(session: ProviderSessionRef): Promise<ProviderDesconexao>;

  /**
   * Derruba e reconecta a sessão, sem perder o pareamento.
   *
   * É a saída para a sessão que o provider dá como conectada mas que parou de
   * entregar mensagens - reconectar por dentro evita o caminho longo de
   * desconectar e ler o QR de novo.
   *
   * ⚠️ Só vale para sessão ativa: reiniciar o que está desconectado não tem o
   * que reconectar, e o provider recusa.
   */
  restartConnection(session: ProviderSessionRef): Promise<void>;

  /**
   * Estado da sessão **no provider**, consultado na hora.
   *
   * Existe porque o nosso banco guarda o último estado que um evento nos
   * contou, e eventos se perdem: sem uma consulta direta não há como saber se
   * o canal marcado como conectado ainda está.
   *
   * `null` quando a sessão não existe no provider - distinto de desconectada.
   */
  fetchConnectionStatus(session: ProviderSessionRef): Promise<ProviderConnectionStatus | null>;

  /** Dados da conta conectada - usado para descobrir o número do canal. */
  getClientInfo(session: ProviderSessionRef): Promise<ProviderClientInfo>;

  getProfilePicUrl(session: ProviderSessionRef, remoteJid: string): Promise<string>;

  /** Número em formato apenas dígitos, sem o sufixo do JID. */
  getFormattedNumber(session: ProviderSessionRef, remoteJid: string): Promise<string>;

  /**
   * Se o número tem WhatsApp, e qual é o JID dele.
   *
   * O caminho inverso do `getFormattedNumber`. Serve ao cadastro manual de
   * contato: montar o JID a partir do telefone erraria, porque o nono dígito
   * dos celulares brasileiros nem sempre coincide com o que o WhatsApp usa
   * internamente - só o provider sabe o JID verdadeiro.
   */
  verificaNumero(
    session: ProviderSessionRef,
    numero: string,
  ): Promise<ProviderNumeroVerificado | null>;

  /** `parte: 'audio'`: o som embutido da figurinha com áudio, no lugar da imagem. */
  downloadMedia(
    session: ProviderSessionRef,
    messageId: string,
    chatId: string,
    parte?: 'audio',
  ): Promise<MessageMedia>;

  sendMessage(
    session: ProviderSessionRef,
    to: string,
    message: string,
    typingDelayMs?: number,
  ): Promise<ProviderSentMessage>;

  /** Localização fixa (não a "em tempo real"); sem miniatura do mapa. */
  sendLocation(
    session: ProviderSessionRef,
    to: string,
    latitude: number,
    longitude: number,
    endereco?: string,
  ): Promise<ProviderSentMessage>;

  replyMessage(
    session: ProviderSessionRef,
    chatId: string,
    messageId: string,
    message: string,
  ): Promise<ProviderSentMessage>;

  /**
   * @param fromMe se a mensagem **reagida** é nossa. A Evolution localiza a
   * mensagem pela chave completa, e errar este campo faz a reação não ser
   * aplicada - sem erro, porque a requisição em si é aceita.
   */
  sendReaction(
    session: ProviderSessionRef,
    chatId: string,
    messageId: string,
    reaction: string,
    fromMe: boolean,
  ): Promise<void>;

  /**
   * Revoga a mensagem para todos os participantes da conversa.
   * `fromMe` é obrigatório: o WhatsApp exige a chave completa para revogar.
   */
  deleteMessage(
    session: ProviderSessionRef,
    chatId: string,
    messageId: string,
    fromMe: boolean,
  ): Promise<void>;

  /**
   * Altera o texto de uma mensagem já enviada.
   *
   * O WhatsApp só permite editar texto, e dentro de uma janela de 15 minutos
   * a partir do envio.
   */
  editMessage(
    session: ProviderSessionRef,
    chatId: string,
    messageId: string,
    texto: string,
  ): Promise<void>;

  /**
   * Marca mensagens recebidas como lidas no WhatsApp do contato - o que produz
   * o tique azul do lado dele.
   */
  markAsRead(session: ProviderSessionRef, mensagens: ProviderMessageRef[]): Promise<void>;

  /**
   * Envia mídia a partir de uma URL pública ou base64.
   * Preferir URL: evita trafegar bytes e não tem limite de tamanho de corpo.
   */
  sendMedia(session: ProviderSessionRef, media: ProviderMediaPayload): Promise<ProviderSentMessage>;
}

/** Identifica a sessão no provider e traz o que é necessário para autenticar. */
/** O resultado de encerrar uma sessão. */
export type ProviderDesconexao = {
  /** `true` quando o socket já estava morto antes do pedido. */
  jaEstavaSemConexao: boolean;
};

export type ProviderSessionRef = {
  /** `session_id` do canal - na Evolution corresponde ao `instanceName`. */
  sessionId: string;
  /** Token da própria instância, quando o provider oferecer um. */
  instanceToken?: string | null;
  /** Id do canal, usado para persistir dados devolvidos pelo provider. */
  channelId?: number;
};

/** Chamada recebida, normalizada a partir do evento do provider. */
export type ProviderChamada = {
  callId: string;
  /** JID de quem ligou - pode vir em `@lid`, como qualquer evento. */
  remoteJid: string;
  status: string;
  isVideo: boolean;
  isGroup: boolean;
  recebidaEm: Date;
};

/** Preferências do canal que o provider precisa conhecer. */
export type ProviderPreferenciasCanal = {
  /** Rejeita toda chamada recebida, sem tocar no aparelho. */
  rejeitarChamadas: boolean;
};

export type ProviderConnectionState = 'connecting' | 'connected' | 'disconnected' | 'refused';

/** Estado bruto da sessão no provider, já normalizado. */
export type ProviderConnectionStatus = 'connected' | 'connecting' | 'disconnected';

export type ProviderConnectionResult = {
  state: ProviderConnectionState;
  /** String crua do QR, quando o provider já a devolve no connect. */
  qrCode?: string | null;
  /** Código de pareamento (`XXXX-XXXX`), quando pedido via `number`. */
  pairingCode?: string | null;
  /** Token da instância recém-criada, a ser persistido pelo chamador. */
  instanceToken?: string | null;
};

/** Resultado da consulta de um número no provider. */
export type ProviderNumeroVerificado = {
  /** Se o número tem conta no WhatsApp. */
  existe: boolean;
  /** O JID verdadeiro, quando existe - é o que vai para `contacts.remote_jid`. */
  remoteJid: string | null;
  /** Nome público do perfil, quando o provider o devolve. */
  nome?: string | null;
};

export type ProviderClientInfo = {
  /** Número do dono da sessão, apenas dígitos. */
  phoneNumber: string | null;
  pushName?: string | null;
  profilePicUrl?: string | null;
};

/**
 * `voice` é a mensagem de voz gravada na hora (PTT), que o WhatsApp exibe como
 * bolha com forma de onda; `audio` é um arquivo de áudio anexado. A distinção
 * existe no protocolo, não só na aparência.
 */
export type ProviderMediaType = 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker';

export type ProviderMediaPayload = {
  to: string;
  mediaType: ProviderMediaType;
  /** URL pública (preferencial) ou base64 puro. */
  media: string;
  mimetype?: string;
  caption?: string;
  fileName?: string;
  /** Quando presente, a mídia é enviada como resposta a esta mensagem. */
  quotedMessageId?: string;
  /** Tempo para manter a presença "digitando" antes do envio. */
  typingDelayMs?: number;
};

/** Identifica uma mensagem para o provider: o trio que o WhatsApp exige. */
export type ProviderMessageRef = {
  messageId: string;
  chatId: string;
  fromMe: boolean;
};

export type ProviderSentMessage = {
  /** Id da mensagem no WhatsApp, para casar com os eventos de ack. */
  messageId: string;
  timestamp?: number;
  /** Áudio: duração e onda que o gateway mediu ao converter para nota de voz. */
  seconds?: number;
  waveform?: number[];
};

/** Token de injeção para a implementação resolvida pela factory. */
export const WHATSAPP_PROVIDER = 'WHATSAPP_PROVIDER';

/** Resultado do teste de conexão de uma integração. */
export type ProviderTesteConexao = {
  ok: boolean;
  /** Mensagem pronta para a tela - já traduzida do erro do provider. */
  mensagem: string;
  /** Quantas sessões o provider já conhece; ajuda a confirmar que é o servidor certo. */
  instancias?: number;
};
