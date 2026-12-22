import { Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { SupportChats } from '../../entities/support-chats.entity';
import { Channels } from 'channels/entities/channels.entity';
import { MessageTypes } from '@/@types';

@Entity('support_chat_messages')
export class SupportChatMessages {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'support_chat_id', type: 'bigint' })
  support_chat_id: number;

  @Column({ name: 'channel_id', type: 'bigint' })
  channel_id: number;

  @Column({ name: 'message_id', length: 50, type: 'varchar', unique: true })
  message_id: string;

  @Column({ name: 'datetime', type: 'timestamptz' })
  datetime: Date;

  @Column({ name: 'ack', type: 'int' })
  ack: number;

  @Column({ name: 'type', type: 'varchar', length: 30 })
  type: MessageTypes;

  @Column({
    name: 'from_me',
    type: 'boolean',
    default: false,
  })
  from_me: boolean;

  /**
   * Mensagem gerada pelo sistema (saudação, despedida, aviso de serviço, aviso
   * de inatividade, efeito de chatbot), não digitada por um atendente - mesmo
   * assim `from_me = true`, já que sai do nosso número. Sem coluna própria, a
   * tela e a auditoria não tinham como diferenciar as duas origens: ambas
   * apareciam como se o atendente da conversa tivesse escrito.
   */
  @Column({ name: 'is_automatic', type: 'boolean', default: false })
  is_automatic: boolean;

  @Column({ name: 'content', type: 'text', nullable: true })
  content: string | null;

  @Column({
    name: 'has_media',
    type: 'boolean',
    default: false,
  })
  has_media: boolean;

  @Column({ name: 'media_url', type: 'varchar', nullable: true, length: 255 })
  media_url: string | null;

  @Column({ name: 'media_type', type: 'varchar', nullable: true, length: 20 })
  media_type: string | null;

  @Column({ name: 'media_size', type: 'int', nullable: true, default: null })
  media_size: number | null;

  /** Nome original do arquivo - é o que identifica um documento na conversa. */
  @Column({ name: 'file_name', type: 'varchar', length: 255, nullable: true })
  file_name: string | null;

  /**
   * Mídia removida do storage pela política de retenção. Distinto de
   * `is_deleted`: a mensagem segue válida, apenas o arquivo não está mais
   * disponível - o front deve mostrar "mídia expirada", não "mensagem apagada".
   */
  @Column({ name: 'media_expired', type: 'boolean', default: false })
  media_expired: boolean;

  @Column({ name: 'media_expired_at', type: 'timestamptz', nullable: true })
  media_expired_at: Date | null;

  @Column({ name: 'has_quoted', type: 'boolean', default: false })
  has_quoted: boolean;

  /** Mensagem encaminhada (recebida com `isForwarded`); só identificação visual. */
  @Column({ name: 'is_forwarded', type: 'boolean', default: false })
  is_forwarded: boolean;

  @Column({ name: 'quoted_msg_id', type: 'varchar', length: 50, nullable: true })
  quoted_msg_id: string | null;

  @Column({ name: 'quoted_msg', type: 'text', nullable: true })
  quoted_msg: string | null;

  @Column({ name: 'from', type: 'varchar', nullable: false, length: 60 })
  from: string;

  @Column({ name: 'to', type: 'varchar', nullable: false, length: 60 })
  to: string;

  @Column({ name: 'device_type', type: 'varchar', nullable: true, length: 45 })
  device_type: string | null;

  @Column({
    name: 'is_deleted',
    type: 'boolean',
    default: false,
  })
  is_deleted: boolean;

  /**
   * Quando a mensagem foi ocultada do portal ("apagar para mim").
   *
   * Distinta de `is_deleted`, que é a revogação no WhatsApp: aqui a mensagem
   * segue no aparelho do contato, apenas não aparece mais para os atendentes.
   * A linha é preservada para não perder o registro do atendimento.
   */
  @Column({ name: 'hidden_at', type: 'timestamptz', nullable: true })
  hidden_at: Date | null;

  /**
   * Enviada pelo sistema e **nunca** exibida na conversa (hoje só a rejeição
   * automática de chamada). Some da consulta, sem marcador na tela - distinto
   * de `hidden_at`, que deixa o aviso "Mensagem removida do sistema".
   */
  @Column({ name: 'is_system_hidden', type: 'boolean', default: false })
  is_system_hidden: boolean;

  @Column({
    name: 'is_edited',
    type: 'boolean',
    default: false,
  })
  is_edited: boolean;

  @Column({
    name: 'is_gif',
    type: 'boolean',
    default: false,
  })
  is_gif: boolean;

  @Column({
    name: 'has_reaction',
    type: 'boolean',
    default: false,
  })
  has_reaction: boolean;

  /**
   * Reações da mensagem, um emoji por pessoa: `{ "<jid>": "<emoji>" }`.
   *
   * O mapa por autor é o que permite trocar e remover a reação de alguém sem
   * mexer nas outras - o WhatsApp dá a cada participante uma reação, que ele
   * pode alterar ou tirar.
   */
  /** Onda da nota de voz (alturas de 0 a 100); nula quando não veio. */
  @Column({ name: 'waveform', type: 'jsonb', nullable: true })
  waveform: number[] | null;

  /** Som da figurinha com áudio: key do storage, convertida em URL na saída, como `media_url`. */
  @Column({ name: 'sticker_audio_url', type: 'varchar', nullable: true })
  sticker_audio_url: string | null;

  @Column({ name: 'reaction', type: 'jsonb', default: () => "'{}'::jsonb" })
  reaction: Record<string, string>;

  @Column({ name: 'raw_payload', type: 'text', nullable: false, select: false })
  raw_payload: string;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'CURRENT_TIMESTAMP' })
  created_at: Date;

  @Column({
    name: 'updated_at',
    type: 'timestamptz',
    default: () => 'CURRENT_TIMESTAMP',
    onUpdate: 'CURRENT_TIMESTAMP',
  })
  updated_at: Date;

  @ManyToOne(() => SupportChats, (supportChat) => supportChat.supportChatMessages)
  @JoinColumn({ name: 'support_chat_id' })
  supportChats: SupportChats;

  @ManyToOne(() => Channels, (channel) => channel.supportChatMessages)
  @JoinColumn({ name: 'channel_id' })
  channels: Channels;
}
