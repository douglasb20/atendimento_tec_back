/**
 * Tipos do payload da Evolution API v2.3.7.
 *
 * Espelham o que a Evolution realmente envia - conferido no código-fonte
 * (`src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts` e
 * `src/api/integrations/event/webhook/webhook.controller.ts`). Ficam confinados
 * a esta pasta: acima da camada de provider o resto da aplicação só vê os tipos
 * normalizados.
 */

/** Nomes de evento como chegam no webhook (lowercase-dotted). */
export enum EvolutionEvent {
  APPLICATION_STARTUP = 'application.startup',
  QRCODE_UPDATED = 'qrcode.updated',
  CONNECTION_UPDATE = 'connection.update',
  STATUS_INSTANCE = 'status.instance',
  MESSAGES_SET = 'messages.set',
  MESSAGES_UPSERT = 'messages.upsert',
  MESSAGES_UPDATE = 'messages.update',
  MESSAGES_EDITED = 'messages.edited',
  MESSAGES_DELETE = 'messages.delete',
  SEND_MESSAGE = 'send.message',
  SEND_MESSAGE_UPDATE = 'send.message.update',
  CONTACTS_SET = 'contacts.set',
  CONTACTS_UPSERT = 'contacts.upsert',
  CONTACTS_UPDATE = 'contacts.update',
  CHATS_SET = 'chats.set',
  CHATS_UPSERT = 'chats.upsert',
  CHATS_UPDATE = 'chats.update',
  CHATS_DELETE = 'chats.delete',
  PRESENCE_UPDATE = 'presence.update',
  GROUPS_UPSERT = 'groups.upsert',
  GROUP_UPDATE = 'group.update',
  GROUP_PARTICIPANTS_UPDATE = 'group.participants.update',
  CALL = 'call',
  LABELS_EDIT = 'labels.edit',
  LABELS_ASSOCIATION = 'labels.association',
}

/**
 * Status de entrega. A Evolution manda a string, não o índice
 * (ver `src/utils/renderStatus.ts` no projeto dela).
 */
export enum EvolutionStatus {
  ERROR = 'ERROR',
  PENDING = 'PENDING',
  SERVER_ACK = 'SERVER_ACK',
  DELIVERY_ACK = 'DELIVERY_ACK',
  READ = 'READ',
  PLAYED = 'PLAYED',
  DELETED = 'DELETED',
  EDITED = 'EDITED',
}

/** Envelope do webhook (`webhook.controller.ts:93-103`). */
export type EvolutionWebhookBody<T = unknown> = {
  event: string;
  instance: string;
  data: T;
  sender?: string;
  /** Vem nulo salvo AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=true - não usar para autenticar. */
  apikey?: string | null;
  date_time?: string;
  destination?: string;
  server_url?: string;
  /** Presentes apenas em messages.set. */
  isLatest?: boolean;
  progress?: number;
};

/**
 * Payload de `send.message.update` - a edição partida da nossa instância.
 * Formato próprio: o texto novo vem em `editedMessage`, e o instante em
 * milissegundos, ao contrário do `messageTimestamp` em segundos do upsert.
 */
export type EvolutionEditedData = {
  key?: EvolutionMessageKey;
  /**
   * Editar a legenda de uma mídia traz o nó da própria mídia
   * (`imageMessage`, `videoMessage`...), com a legenda nova em `caption` -
   * não só os dois campos de texto.
   */
  editedMessage?: {
    extendedTextMessage?: { text?: string };
    conversation?: string;
  } & EvolutionMessageContent;
  timestampMs?: number;
  type?: number;
};

/**
 * `call` - chamada recebida. O Baileys emite `offer` ao tocar e `terminate` ao
 * encerrar; só o primeiro interessa, o segundo chegaria logo depois da nossa
 * própria rejeição e duplicaria o aviso.
 */
export type EvolutionCallData = {
  id?: string;
  from?: string;
  status?: 'offer' | 'ringing' | 'timeout' | 'reject' | 'accept' | 'terminate';
  isVideo?: boolean;
  isGroup?: boolean;
  date?: string;
};

export type EvolutionMessageKey = {
  remoteJid: string;
  fromMe: boolean;
  id: string;
  participant?: string;
  remoteJidAlt?: string;
  participantAlt?: string;
  /** Marca do Baileys na visualização única: o evento chega sem `message`. */
  isViewOnce?: boolean;
};

/** ContextInfo do Baileys - carrega a mensagem citada e as menções. */
export type EvolutionContextInfo = {
  stanzaId?: string;
  participant?: string;
  isForwarded?: boolean;
  quotedMessage?: EvolutionMessageContent;
  mentionedJid?: string[];
  expiration?: number;
};

/**
 * Conteúdo da mensagem. A Evolution normaliza `extendedTextMessage` para
 * `conversation` e achata `documentWithCaptionMessage` (`prepareMessage`).
 */
export type EvolutionMessageContent = {
  conversation?: string;
  /** Opção escolhida numa lista / botão (pesquisa, menu do chatbot). */
  listResponseMessage?: { title?: string; singleSelectReply?: { selectedRowId?: string }; contextInfo?: EvolutionContextInfo };
  buttonsResponseMessage?: { selectedButtonId?: string; selectedDisplayText?: string; contextInfo?: EvolutionContextInfo };
  templateButtonReplyMessage?: { selectedId?: string; selectedDisplayText?: string; contextInfo?: EvolutionContextInfo };
  imageMessage?: EvolutionMediaContent;
  videoMessage?: EvolutionMediaContent & { gifPlayback?: boolean };
  audioMessage?: EvolutionMediaContent & { ptt?: boolean; seconds?: number; waveform?: unknown };
  documentMessage?: EvolutionMediaContent & { fileName?: string; title?: string };
  /** `audioMessage`: o som da figurinha com áudio, embutido nela. */
  stickerMessage?: EvolutionMediaContent & { audioMessage?: EvolutionMediaContent };
  ptvMessage?: EvolutionMediaContent;
  contactMessage?: { displayName?: string; vcard?: string };
  contactsArrayMessage?: { contacts?: { displayName?: string; vcard?: string }[] };
  locationMessage?: {
    degreesLatitude?: number;
    degreesLongitude?: number;
    name?: string;
    address?: string;
  };
  reactionMessage?: { key?: EvolutionMessageKey; text?: string };
  protocolMessage?: { key?: EvolutionMessageKey; type?: string };
  editedMessage?: unknown;
  templateMessage?: EvolutionTemplateMessage;
  /** Mensagem interativa; o botão `payment_info` carrega a chave Pix estática. */
  interactiveMessage?: {
    nativeFlowMessage?: { buttons?: { name?: string; buttonParamsJson?: string }[] };
  };
  buttonsMessage?: EvolutionButtonsMessage;
  listMessage?: EvolutionListMessage;
  /** Adicionado pela Evolution quando o webhook está com base64 habilitado. */
  base64?: string;
  /** Adicionado quando a Evolution tem storage S3/MinIO configurado. */
  mediaUrl?: string;
  speechToText?: string;
};

export type EvolutionMediaContent = {
  url?: string;
  mimetype?: string;
  caption?: string;
  fileLength?: string | number;
  fileName?: string;
  seconds?: number;
  height?: number;
  width?: number;
  contextInfo?: EvolutionContextInfo;
};

/**
 * Mensagens com opções clicáveis - usadas por campanhas e bots.
 *
 * As três guardam o texto fora de `conversation`, e cada uma num lugar
 * diferente: é o que fazia elas chegarem com `content` vazio.
 *
 * Aqui elas são só histórico - o atendente não tem como clicar nas opções -,
 * então o mapper achata tudo em texto. Só os campos que o mapper lê estão
 * declarados; o resto do payload é ignorado de propósito.
 */
export type EvolutionTemplateMessage = {
  /** O Baileys entrega o template já preenchido neste nó. */
  hydratedTemplate?: {
    hydratedTitleText?: string;
    hydratedContentText?: string;
    hydratedFooterText?: string;
    hydratedButtons?: {
      quickReplyButton?: { displayText?: string };
      urlButton?: { displayText?: string; url?: string };
      callButton?: { displayText?: string; phoneNumber?: string };
    }[];
  };
};

export type EvolutionButtonsMessage = {
  contentText?: string;
  footerText?: string;
  buttons?: { buttonText?: { displayText?: string } }[];
};

export type EvolutionListMessage = {
  title?: string;
  description?: string;
  footerText?: string;
  /** As opções vêm agrupadas em seções, cada uma com o seu título. */
  sections?: { title?: string; rows?: { title?: string; description?: string }[] }[];
};

/** Payload de `messages.upsert` e `send.message` - key aninhado. */
export type EvolutionUpsertData = {
  key: EvolutionMessageKey;
  pushName?: string;
  status?: string;
  message: EvolutionMessageContent;
  contextInfo?: EvolutionContextInfo;
  messageType: string;
  /** Em segundos. */
  messageTimestamp: number;
  instanceId?: string;
  /** Dispositivo de origem: substitui o `deviceType` do whatsapp-web.js. */
  source?: string;
};

/** Payload de `messages.update` - achatado, sem `key` aninhado. */
export type EvolutionUpdateData = {
  keyId: string;
  remoteJid: string;
  fromMe: boolean;
  participant?: string;
  status?: string;
  messageId?: string;
  message?: EvolutionMessageContent;
  pollUpdates?: unknown;
};

/** Payload de `messages.delete`: a própria key mais o status. */
export type EvolutionDeleteData = EvolutionMessageKey & {
  status?: string;
};

/** Payload de `qrcode.updated` - o QR vem num nível extra. */
export type EvolutionQrCodeData = {
  qrcode?: {
    instance?: string;
    pairingCode?: string | null;
    /**
     * Só no gateway Zapo: o WhatsApp recusou o pedido de código de pareamento.
     * `limite` = excesso de tentativas (`429 rate-overlimit`); `erro` = outro.
     */
    pairingError?: 'limite' | 'erro' | null;
    /** String crua do QR: é esta que o front renderiza. */
    code?: string;
    /** Data URL (`data:image/png;base64,...`), não base64 puro. */
    base64?: string;
    count?: number;
  };
  /** Presentes quando o limite de leituras do QR é atingido. */
  message?: string;
  statusCode?: number;
};

export type EvolutionConnectionData = {
  instance?: string;
  state?: 'connecting' | 'open' | 'close' | 'refused';
  statusReason?: number;
  wuid?: string;
  profileName?: string;
  profilePictureUrl?: string;
};

export type EvolutionContactData = {
  remoteJid: string;
  pushName?: string;
  profilePicUrl?: string;
  instanceId?: string;
};

export type EvolutionChatData = {
  remoteJid?: string;
  id?: string;
  unreadCount?: number;
  instanceId?: string;
};

// == Respostas das chamadas HTTP ==

export type EvolutionInstanceCreateResponse = {
  instance?: {
    instanceName?: string;
    instanceId?: string;
    integration?: string;
    status?: string;
  };
  /** Token da instância criada. */
  hash?: string;
  qrcode?: EvolutionQrCodeData['qrcode'];
};

/**
 * Retorno de `GET /instance/connect/:instanceName`. É polimórfico
 * (`instance.controller.ts:309-344`): pode vir o estado, o objeto de QR cru,
 * ou um erro - sempre com HTTP 200.
 */
export type EvolutionConnectResponse = {
  instance?: { instanceName?: string; state?: string; status?: string };
  pairingCode?: string | null;
  code?: string;
  base64?: string;
  count?: number;
  qrcode?: EvolutionQrCodeData['qrcode'];
  error?: boolean;
  message?: string | string[];
};

export type EvolutionConnectionStateResponse = {
  instance?: { instanceName?: string; state?: string };
};

export type EvolutionSendResponse = {
  key?: EvolutionMessageKey;
  message?: EvolutionMessageContent;
  messageTimestamp?: number | string;
  status?: string;
};

export type EvolutionBase64Response = {
  mediaType?: string;
  fileName?: string;
  caption?: string;
  size?: { fileLength?: number | string; height?: number; width?: number };
  mimetype?: string;
  /** Base64 puro, sem o prefixo `data:`. */
  base64?: string;
};

/**
 * Resposta de `POST /chat/whatsappNumbers` - um item por número consultado.
 *
 * `jid` é o identificador verdadeiro do contato no WhatsApp, e vem só quando
 * `exists` é true.
 */
export type EvolutionNumeroVerificadoResponse = {
  exists: boolean;
  jid?: string | null;
  number?: string | null;
  name?: string | null;
};
