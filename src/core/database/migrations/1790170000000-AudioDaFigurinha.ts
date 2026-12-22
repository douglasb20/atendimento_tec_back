import { MigrationInterface, QueryRunner, TableColumn } from 'typeorm';

/**
 * Figurinha com som (WhatsApp): o áudio vem embutido na figurinha e é baixado
 * à parte. Guarda a key do storage, como `media_url`; nula nas figurinhas sem
 * som e em todas as outras mensagens.
 */
export class AudioDaFigurinha1790170000000 implements MigrationInterface {
  private readonly coluna = new TableColumn({ name: 'sticker_audio_url', type: 'varchar', isNullable: true });

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn('support_chat_messages', this.coluna);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumn('support_chat_messages', this.coluna.name);
  }
}
