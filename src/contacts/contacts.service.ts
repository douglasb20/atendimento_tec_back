import { randomUUID } from 'crypto';
import { nomeCompleto, runInTransaction } from '@/Utils';
import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { Clients } from 'clients/entities/clients.entity';
import { DataSource, EntityManager } from 'typeorm';
import { WhatsappService } from 'whatsapp/whatsapp.service';
import { CustomFieldsService } from '@/custom-fields/custom-fields.service';
import { PresignedUpload, StorageService } from '@/storage/storage.service';
import { ChannelsRepository } from '@/channels/channels.repository';
import { ContactsRepository } from './contacts.repository';
import { CreateContactsDto } from './dto/create-contacts.dto';
import { UpdateContactsDto } from './dto/update-contacts.dto';
import { SignContactAvatarDto } from './dto/sign-contact-avatar.dto';
import { Contacts } from './entities/contacts.entity';
import { RedisCacheRepository } from '@/redis-cache/redis-cache.repository';
import { fotoVencida } from './foto-whatsapp';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { interromperAutomacoesContato, permiteAutomacaoContato } from './politica-atendimento';

/** Prefixo fixo no servidor - nunca vindo do body, mesmo padrão do
 * `sign-media` do chatbot (mais seguro que aceitar prefixo do cliente). */
const PREFIXO_AVATAR_CONTATO = 'contact/avatar';

/**
 * Telefone em dígitos, com o DDI do Brasil quando for um número nacional.
 *
 * A máscara do formulário é nacional - `(64) 99269-8043` -, mas o WhatsApp
 * identifica o contato pelo número internacional: sem o `55` a verificação
 * responde que não existe, e um número válido seria marcado como sem WhatsApp.
 *
 * Só acrescenta o prefixo a 10 ou 11 dígitos, que é o formato nacional (DDD +
 * 8 ou 9). Qualquer outro tamanho passa intacto: um `+1 555 123 4567` também
 * tem 11 dígitos depois do `+`, mas já começa com o DDI dele, e prefixá-lo
 * produziria um número diferente do digitado.
 */
export function comDdiBrasil(telefone?: string): string {
  const digitos = (telefone ?? '').replace(/\D/g, '');
  if (!digitos) return '';

  // Começar com 55 e ter 12 ou 13 dígitos já é o formato final.
  if (digitos.startsWith('55') && digitos.length >= 12) return digitos;

  // O `+` marca que quem digitou informou o país - respeitar sempre.
  if (telefone?.trim().startsWith('+')) return digitos;

  return digitos.length === 10 || digitos.length === 11 ? `55${digitos}` : digitos;
}

@Injectable()
export class ContactsService {
  private readonly logger = new Logger(ContactsService.name);

  constructor(
    private contactRepository: ContactsRepository,
    private whatsappService: WhatsappService,
    private customFieldsService: CustomFieldsService,
    private storageService: StorageService,
    private channelsRepository: ChannelsRepository,
    private dataSource: DataSource,
    private readonly eventos: EventEmitter2,
    private readonly redisCache: RedisCacheRepository,
  ) {}

  /**
   * `avatar_url` guarda a **key** do bucket, não a URL - a API nunca pode
   * devolvê-la crua (o `next/image` do front rejeita: "must start with a
   * leading slash or be an absolute URL"). Mesma tradução que
   * `SupportChatsService.traduzAvatares` já faz para o contato dentro de uma
   * conversa; aqui cobre os retornos diretos deste módulo (listagem,
   * criação, atualização, busca de foto do WhatsApp).
   *
   * `is_avatar_external` (a foto do WhatsApp) já é uma URL pronta - convertê-la
   * de novo apontaria para um objeto que não existe no nosso bucket.
   * `getPublicUrl` é idempotente, então repetir a chamada não faz mal.
   */
  private traduzAvatar<T extends Contacts | null | undefined>(contact: T): T {
    if (contact?.avatar_url && !contact.is_avatar_external) {
      contact.avatar_url = this.storageService.getPublicUrl(contact.avatar_url);
    }
    return contact;
  }

  async getAllContacts() {
    // `camposPersonalizados` vem junto: a listagem os exibe, e buscá-los
    // depois seria uma consulta por linha. `client` pelo mesmo motivo - a
    // busca de contato (novo atendimento, por exemplo) procura também pelo
    // nome do cliente, que é como o atendente costuma se lembrar de quem é.
    const contatos = await this.contactRepository.find({
      where: { status: 1 },
      relations: ['camposPersonalizados', 'client'],
      order: { name: 'ASC', last_name: 'ASC' },
    });

    contatos.forEach((contato) => this.traduzAvatar(contato));
    return contatos;
  }

  async saveContactsFromClient(contacts: CreateContactsDto[], client: Clients) {
    const contactsNew = contacts.map((contact) => ({
      ...contact,
      ...(contact.id !== undefined && { id: Number(contact.id) }),
      client_id: client.id,
    })) as Contacts[];

    return await this.contactRepository.save(contactsNew);
  }

  /**
   * Cadastro manual de contato, pela tela.
   *
   * Antes de gravar, pergunta ao provider se o número tem WhatsApp e qual é o
   * JID. Sem isso o contato nasceria sem `remote_jid`, e a primeira mensagem
   * dele criaria um segundo registro - o `findOrCreateByRemoteJid` busca só por
   * esse campo. Montar o JID concatenando o telefone erraria: o nono dígito dos
   * celulares brasileiros nem sempre coincide com o que o WhatsApp usa.
   *
   * A verificação é informativa, nunca bloqueante. Número sem WhatsApp, provider
   * fora do ar ou nenhum canal conectado: o contato é gravado do mesmo jeito,
   * com `remote_jid` nulo, e a resposta diz o que aconteceu.
   */
  async createContact(createContactDto: CreateContactsDto): Promise<Contacts & { aviso?: string }> {
    const numero = comDdiBrasil(createContactDto.phone);
    const verificado = numero ? await this.whatsappService.verificaNumero(numero) : null;

    if (numero && !verificado) {
      this.logger.warn(`Contato ${createContactDto.name}: número ${numero} não pôde ser verificado`);
    }

    const contact = await runInTransaction(this.dataSource, async (manager) => {
      const jid = verificado?.existe ? verificado.remoteJid : null;

      // Um contato com este JID já existe quando a pessoa já escreveu: nesse
      // caso a tela estaria criando uma duplicata do que o webhook já criou.
      if (jid) {
        const existente = await manager.findOneBy(Contacts, { remote_jid: jid });
        if (existente) {
          throw new ConflictException(
            `Este número já está cadastrado no contato "${nomeCompleto(existente)}"`,
          );
        }
      }

      // O número que o WhatsApp reconheceu ganha do digitado: o provider
      // devolve a forma canônica, e ela pode divergir - o nono dígito de
      // celulares antigos existe no discado e não no JID. Gravar o digitado
      // deixaria `phone` e `remote_jid` apontando para números diferentes.
      const numeroCanonico = jid ? jid.split('@')[0] : numero;

      const novo = manager.create(Contacts, {
        name: createContactDto.name,
        ignore_support: createContactDto.ignore_support ?? false,
        automation_disabled: createContactDto.automation_disabled ?? false,
        phone: numeroCanonico || null,
        client_id: createContactDto.client_id ?? null,
        remote_jid: jid,
        status: 1,
      });

      const salvo = await manager.save(Contacts, novo);

      // Validado antes de gravar: um valor fora do tipo derruba a transação
      // inteira, e o contato não fica meio criado.
      if (createContactDto.campos?.length) {
        const valores = await this.customFieldsService.validaValores(
          createContactDto.campos,
          'contato',
          manager,
        );

        await this.customFieldsService.sincronizaValores(salvo.id, valores, 'contato', manager);
      }

      return salvo;
    });

    this.logger.log(`Contato ${contact.id} criado (remote_jid=${contact.remote_jid ?? 'nenhum'})`);

    // O aviso vai junto do contato, não como erro: o cadastro deu certo, e a
    // tela decide como contá-lo a quem cadastrou.
    if (!numero) return contact;
    if (!verificado) {
      return Object.assign(contact, {
        aviso: 'Não foi possível verificar o número no WhatsApp agora. O contato foi salvo.',
      });
    }
    if (!verificado.existe) {
      return Object.assign(contact, {
        aviso: 'Este número não tem WhatsApp. O contato foi salvo, mas não receberá mensagens.',
      });
    }

    return contact;
  }

  async deleteContact(contact_id: number) {
    return runInTransaction(this.dataSource, async (manager) => {
      try {
        await this.contactRepository.deleteContact(contact_id, manager);
      } catch (err) {
        this.logger.error(err.message);
        throw new BadRequestException(err.message);
      }
    });
  }

  async updateContact(
    updateContactDto: UpdateContactsDto,
    contact_id: number,
    client_id: number = null,
  ) {
    let conversasAtualizadas: number[] = [];
    const salvo = await runInTransaction(this.dataSource, async (manager) => {
      try {
        const atual = await this.contactRepository.findById(contact_id);

        // `=== null`, não "falsy": remover é pedir `avatar_url: null`
        // explicitamente. Ausente, o repository mantém o que já está
        // gravado - mesma distinção que `UsersService.updateUser` já faz.
        if (updateContactDto.avatar_url === null && atual?.avatar_url && atual.avatar_is_manual) {
          await this.storageService.deleteObject(atual.avatar_url);
        }

        // Troca de foto manual: a nova veio com key própria (`signAvatar`),
        // então a anterior ficaria órfã no bucket.
        const trocouFotoManual =
          updateContactDto.changed_avatar &&
          updateContactDto.avatar_url &&
          atual?.avatar_is_manual &&
          atual.avatar_url &&
          atual.avatar_url !== updateContactDto.avatar_url;
        if (trocouFotoManual) {
          await this.storageService.deleteObject(atual.avatar_url);
        }

        const dadosContato = {
          ...updateContactDto,
          // A key só foi enviada porque um upload manual acabou de
          // acontecer (`changed_avatar`) - sem isso `avatar_url` poderia
          // vir de outro fluxo e marcar `is_manual` por engano.
          ...(updateContactDto.changed_avatar && {
            is_avatar_external: false,
            avatar_is_manual: true,
          }),
          // Remoção explícita: volta a deixar o webhook preencher de novo.
          ...(updateContactDto.avatar_url === null && { avatar_is_manual: false }),
          // Só o PATCH da tela de edição passa por aqui - o webhook grava o
          // nome direto em `findOrCreateByRemoteJid`, sem passar por este
          // DTO. Um `name` presente é sempre o atendente editando de
          // propósito, e a partir daí o `pushName` do WhatsApp não deve mais
          // sobrescrevê-lo.
          ...(updateContactDto.name && { name_is_manual: true }),
        };

        const contact = await this.contactRepository.updateContact(
          contact_id,
          dadosContato,
          manager,
          client_id,
        );

        if (('automation_disabled' in updateContactDto || 'ignore_support' in updateContactDto)
          && !permiteAutomacaoContato(contact)) {
          conversasAtualizadas = await interromperAutomacoesContato(contact.id, manager);
        }

        // Só mexe nos campos quando vêm no corpo: um PATCH que não os mencione
        // deixa os valores como estão.
        if (updateContactDto.campos) {
          const valores = await this.customFieldsService.validaValores(
            updateContactDto.campos,
            'contato',
            manager,
          );

          await this.customFieldsService.sincronizaValores(
            contact_id,
            valores,
            'contato',
            manager,
          );
        }

        // Recarregado com a relação: o `save` devolve só as colunas, e quem
        // acabou de associar um cliente precisa do nome dele para exibir.
        const recarregado =
          (await this.contactRepository.findByIdComCliente(contact.id, manager)) ?? contact;

        return this.traduzAvatar(recarregado);
      } catch (err) {
        this.logger.error(err.message);
        throw new BadRequestException(err.message);
      }
    });
    if (conversasAtualizadas.length) this.eventos.emit('contato.automacao-interrompida', { ids: conversasAtualizadas });
    return salvo;
  }

  async getAllContactsByClients(client_id: number) {
    const contatos = await this.contactRepository.find({
      where: { client_id, status: 1 },
      relations: ['camposPersonalizados'],
      order: { name: 'ASC', last_name: 'ASC' },
    });

    contatos.forEach((contato) => this.traduzAvatar(contato));
    return contatos;
  }

  async findOrCreateByRemoteJid(
    {
      sessionId,
      remote_jid,
      remote_jid_alt,
      name,
      last_name,
    }: {
      sessionId: string;
      remote_jid: string;
      /** Outro identificador do mesmo contato, quando o evento traz (`remoteJidAlt`). */
      remote_jid_alt?: string | null;
      name?: string;
      last_name?: string | null;
    },
    manager: EntityManager,
  ): Promise<Contacts> {
    // Casa por qualquer um dos identificadores conhecidos, nas duas colunas: o
    // evento pode vir em `@lid` de quem foi cadastrado pelo telefone, e vice-versa.
    // Mais antigo primeiro, para um eventual par duplicado cair no original.
    const ids = [remote_jid, remote_jid_alt].filter((id): id is string => Boolean(id));
    let contact = await manager.findOne(Contacts, {
      where: ids.flatMap((id) => [{ remote_jid: id }, { lid: id }]),
      order: { id: 'ASC' },
    });
    const lidRecebido = ids.find((id) => id.endsWith('@lid')) ?? null;

    // Diagnóstico do avatar genérico: sem isto não dá para distinguir "contato
    // novo", "já tinha foto" e "tem o campo vazio e vai reconsultar" - os três
    // caminhos são silenciosos e levam ao mesmo resultado na tela.
    this.logger.debug(
      `findOrCreateByRemoteJid ${remote_jid}: ` +
        (contact
          ? `contato ${contact.id} existente, avatar_url=${JSON.stringify(contact.avatar_url)}`
          : 'contato novo'),
    );

    if (!contact) {
      // Vazio para `@lid` (identificador interno, não é telefone) - `null`
      // em vez de string vazia, para a tela distinguir "sem telefone" de um
      // campo zerado por engano.
      const phone = (await this.whatsappService.getFormattedNumber(sessionId, remote_jid)) || null;
      const profilePicUrl = await this.whatsappService.getProfilePicUrl(sessionId, remote_jid);
      contact = manager.create(Contacts, {
        remote_jid,
        // Só vale como segundo identificador quando `remote_jid` é o telefone.
        lid: remote_jid.endsWith('@lid') ? null : lidRecebido,
        name,
        last_name,
        phone,
        avatar_url: profilePicUrl,
        is_avatar_external: true,
        status: 1,
      });

      await manager.save(Contacts, contact);
      return contact;
    }

    // Aprende o `@lid` de um contato cadastrado pelo telefone, para o próximo
    // evento em `@lid` casar. Não sobrescreve um LID já gravado, e não grava um
    // que já pertença a outro contato (o índice único derrubaria a transação).
    if (lidRecebido && !contact.lid && !contact.remote_jid.endsWith('@lid')) {
      const emUso = await manager.existsBy(Contacts, { lid: lidRecebido });
      if (!emUso) {
        contact.lid = lidRecebido;
        await manager.update(Contacts, contact.id, { lid: lidRecebido });
        this.logger.log(`LID ${lidRecebido} associado ao contato ${contact.id}`);
      }
    }

    // Foto do WhatsApp: confere de novo quando está vazia, vencida (a URL do
    // `pps.whatsapp.net` traz a validade em `oe=` e para de abrir depois dela)
    // ou não é conferida há 12 h (tem contato que troca de foto todo dia).
    // Antes só buscava com o campo vazio: as URLs venciam e o avatar sumia para
    // sempre (154 de 155 vencidas em 20/11/2026).
    await this.renovarFotoSePreciso(contact, sessionId, remote_jid, manager);

    // Contato criado a partir de uma mensagem nossa (antes de ele responder)
    // nasce como "Cliente" - mesmo espírito do avatar: preenche o nome de
    // verdade assim que ele chegar, mas só até o atendente editar o cadastro
    // manualmente (`name_is_manual`), que bloqueia de vez. `name === 'Cliente'`
    // no lado de quem chama é sempre o próprio placeholder (mensagem `fromMe`
    // sem contato real) - nunca sobrescreve com ele.
    if (
      name &&
      name !== 'Cliente' &&
      !contact.name_is_manual &&
      contact.name === 'Cliente' &&
      !contact.last_name
    ) {
      contact.name = name;
      contact.last_name = last_name ?? null;
      await manager.update(Contacts, contact.id, { name, last_name: last_name ?? null });
      this.logger.log(`Nome preenchido para o contato ${contact.id} (${name})`);
    }

    // Foto e nome podem ter aguardado a rede enquanto a política foi editada.
    return await manager.findOneBy(Contacts, { id: contact.id }) ?? contact;
  }

  /**
   * Une dois cadastros do mesmo contato (ex.: o criado pelo telefone e o que
   * nasceu de uma mensagem em `@lid`). Tudo do duplicado passa para o principal
   * e o duplicado é apagado de vez - não é o `status = 0` do "excluir", porque
   * o `remote_jid` dele continuaria casando com os eventos.
   *
   * O JID do duplicado, se for `@lid`, vira o `lid` do principal: é isso que faz
   * as próximas mensagens caírem no cadastro certo. O principal só herda o que
   * não tem (cliente, telefone, foto, campos personalizados).
   *
   * Pode sobrar mais de uma conversa aberta no mesmo canal depois da união; o
   * atendente finaliza a que não interessa.
   */
  async mesclarContatos(principal_id: number, duplicado_id: number): Promise<Contacts> {
    if (principal_id === duplicado_id) {
      throw new BadRequestException('Escolha dois contatos diferentes para mesclar');
    }

    return runInTransaction(this.dataSource, async (manager) => {
      const principal = await manager.findOneBy(Contacts, { id: principal_id });
      const duplicado = await manager.findOneBy(Contacts, { id: duplicado_id });
      if (!principal || !duplicado) {
        throw new BadRequestException('Contato não localizado com este id');
      }

      // Valores da duplicata que o principal já tem ficam de fora (chave composta).
      await manager.query(
        `DELETE FROM contact_custom_values d USING contact_custom_values p
          WHERE d.contact_id = $1 AND p.contact_id = $2 AND p.custom_field_id = d.custom_field_id`,
        [duplicado_id, principal_id],
      );
      await manager.query(`UPDATE contact_custom_values SET contact_id = $1 WHERE contact_id = $2`, [
        principal_id,
        duplicado_id,
      ]);
      for (const tabela of ['support_chats', 'supports', 'chatbot_flow_executions']) {
        await manager.query(`UPDATE ${tabela} SET contact_id = $1 WHERE contact_id = $2`, [
          principal_id,
          duplicado_id,
        ]);
      }

      const lidDuplicado = duplicado.remote_jid.endsWith('@lid')
        ? duplicado.remote_jid
        : duplicado.lid;
      const principalEhLid = principal.remote_jid.endsWith('@lid');

      // Apaga antes de gravar o LID no principal: o índice único não aceita os dois.
      await manager.delete(Contacts, { id: duplicado_id });

      if (!principalEhLid && !principal.lid && lidDuplicado) principal.lid = lidDuplicado;
      principal.client_id ??= duplicado.client_id;
      principal.phone ??= duplicado.phone;
      if (!principal.avatar_url && duplicado.avatar_url) {
        principal.avatar_url = duplicado.avatar_url;
        principal.is_avatar_external = duplicado.is_avatar_external;
        principal.avatar_is_manual = duplicado.avatar_is_manual;
      }
      await manager.save(Contacts, principal);

      this.logger.log(`Contato ${duplicado_id} mesclado em ${principal_id}`);
      return this.traduzAvatar(principal);
    });
  }

  /**
   * Assinatura de upload para o avatar manual do contato.
   *
   * Prefixo fixo no servidor (`PREFIXO_AVATAR_CONTATO`), nunca vindo do
   * body - mesma decisão do `sign-media` do chatbot. Key nova a cada troca:
   * o bucket manda guardar os arquivos em cache por 1 ano, e regravar a mesma
   * key deixaria a foto antiga na tela. A anterior é apagada no
   * `updateContact`, quando a nova é gravada.
   */
  async signAvatar(contact_id: number, dto: SignContactAvatarDto): Promise<PresignedUpload> {
    const contact = await this.contactRepository.findById(contact_id);
    if (!contact) {
      throw new BadRequestException('Contato não localizado com este id');
    }

    const extensao = dto.fileType.split('/')[1] ?? 'jpg';
    const key = `${PREFIXO_AVATAR_CONTATO}/${randomUUID()}.${extensao}`;

    return this.storageService.createPresignedPost(key, dto.fileType);
  }

  /** Intervalo mínimo entre duas conferências da foto do mesmo contato. */
  private static readonly CONFERIR_FOTO_MS = 12 * 60 * 60 * 1000;
  /** Mesma regra de `foto-whatsapp.ts`, exposta aqui para quem já usa o serviço. */
  static fotoVencida = fotoVencida;

  /**
   * Busca a foto do WhatsApp de novo quando faz sentido: vazia, vencida ou sem
   * conferência há 12 h (controle no Redis, sem migration). Foto posta à mão
   * pelo atendente nunca é trocada. Devolve `true` se a foto mudou.
   *
   * O Redis só limita a frequência: fora do ar, vazia/vencida ainda renova, e
   * a conferência de rotina fica para depois (falha fechada, para não virar
   * uma ida ao WhatsApp por mensagem).
   */
  async renovarFotoSePreciso(contact: Contacts, sessionId: string, remoteJid: string, manager?: EntityManager): Promise<boolean> {
    if (contact.avatar_is_manual) return false;
    const vazia = !contact.avatar_url;
    const vencida = contact.is_avatar_external && ContactsService.fotoVencida(contact.avatar_url);
    let deRotina = false;
    if (!vazia && !vencida) {
      deRotina = Boolean(await this.redisCache.lock(`avatar:conferido:${contact.id}`, ContactsService.CONFERIR_FOTO_MS).catch(() => null));
      if (!deRotina) return false;
    } else {
      await this.redisCache.lock(`avatar:conferido:${contact.id}`, ContactsService.CONFERIR_FOTO_MS).catch(() => null);
    }

    let nova: string | null;
    try {
      nova = (await this.whatsappService.getProfilePicUrl(sessionId, remoteJid)) || null;
    } catch (erro) {
      this.logger.warn(`Foto do contato ${contact.id} não conferida: ${(erro as Error).message}`);
      return false;
    }
    // Sem foto na resposta: só limpa a que já estava vencida (não abria mesmo).
    // Uma válida pode ser só uma falha momentânea da consulta.
    if (!nova && !vencida) return false;
    if (nova === contact.avatar_url) return false;

    contact.avatar_url = nova;
    contact.is_avatar_external = Boolean(nova);
    const dados = { avatar_url: nova, is_avatar_external: Boolean(nova) };
    if (manager) await manager.update(Contacts, contact.id, dados);
    else await this.contactRepository.update(contact.id, dados);
    this.logger.log(`Foto de perfil ${nova ? 'atualizada' : 'removida (vencida)'} para o contato ${contact.id}`);
    return true;
  }

  /**
   * Busca a foto de perfil do WhatsApp na hora, para um contato que acabou
   * de ter o avatar manual removido - o atendente confirma antes ("quer
   * buscar a foto do contato?"), então esta chamada já é o "sim".
   *
   * Sem canal conectado, ou contato sem foto no WhatsApp: devolve o contato
   * como está (sem foto), sem erro - a ausência de foto não é uma falha.
   */
  async buscarFotoDoWhatsapp(contact_id: number): Promise<Contacts> {
    const contact = await this.contactRepository.findById(contact_id);
    if (!contact) {
      throw new BadRequestException('Contato não localizado com este id');
    }

    const canal = await this.channelsRepository.findQualquerConectado();
    if (!canal) {
      throw new BadRequestException('Nenhum canal conectado para buscar a foto agora');
    }

    const profilePicUrl = await this.whatsappService.getProfilePicUrl(
      canal.session_id,
      contact.remote_jid,
    );

    return runInTransaction(this.dataSource, async (manager) => {
      contact.avatar_url = profilePicUrl || null;
      contact.is_avatar_external = Boolean(profilePicUrl);
      contact.avatar_is_manual = false;

      await manager.update(Contacts, contact.id, {
        avatar_url: contact.avatar_url,
        is_avatar_external: contact.is_avatar_external,
        avatar_is_manual: false,
      });

      const recarregado =
        (await this.contactRepository.findByIdComCliente(contact.id, manager)) ?? contact;

      return this.traduzAvatar(recarregado);
    });
  }
}
