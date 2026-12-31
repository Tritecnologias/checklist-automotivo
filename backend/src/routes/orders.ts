import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { pool } from '../db';
import { requireAuth, allowedTenants, type JwtPayload } from '../middleware/auth';
import { ensureOperationalMecanicosSync } from '../lib/mecanicosSync';
import { fixMojibake, fixMojibakeNullable } from '../lib/encoding';

const router = Router();

// Todos os endpoints de OS exigem autenticação JWT
router.use(requireAuth);

/**
 * Valida se a senha pertence a um usuário com perfil de Administrador ('owner' ou 'manager')
 * e se este administrador tem permissão para a unidade (tenantId) da OS.
 */
async function verifyAdminPassword(params: {
  password?: string;
  adminUserId?: number;
  adminEmail?: string;
  supervisorPin?: string;
  currentUserId: number;
  orderTenantId: number;
}): Promise<{ ok: boolean; message?: string; adminUser?: any }> {
  const { password, adminUserId, adminEmail, supervisorPin, currentUserId, orderTenantId } = params;

  if (supervisorPin && /^\d{4}$/.test(String(supervisorPin).trim())) {
    const pin = String(supervisorPin).trim();
    const [rows] = await pool.query<any>(
      'SELECT id, supervisor_name FROM os_supervisor_pins WHERE pin = ? AND active = 1',
      [pin]
    );
    const record = rows[0];
    if (record) {
      return {
        ok: true,
        adminUser: {
          id: record.id || currentUserId,
          nome: record.supervisor_name,
          role: 'manager',
        },
      };
    }

    const envPin = process.env.SUPERVISOR_PIN;
    if (envPin && pin === envPin) {
      return {
        ok: true,
        adminUser: {
          id: currentUserId,
          nome: 'Supervisor',
          role: 'manager',
        },
      };
    }

    return {
      ok: false,
      message: 'PIN de supervisor inválido.',
    };
  }

  if (!password || !password.trim()) {
    return {
      ok: false,
      message: 'A senha do administrador ou PIN de supervisor é obrigatória para finalizar a Ordem de Serviço.',
    };
  }

  let adminUser: any = null;

  if (adminUserId && Number(adminUserId) > 0) {
    const [rows] = await pool.query<any>(
      'SELECT id, nome, email, senha_hash, role, tenant_id, ativo FROM users WHERE id = ?',
      [Number(adminUserId)]
    );
    adminUser = rows[0];
  } else if (adminEmail && adminEmail.trim()) {
    const [rows] = await pool.query<any>(
      'SELECT id, nome, email, senha_hash, role, tenant_id, ativo FROM users WHERE LOWER(email) = LOWER(?)',
      [adminEmail.trim()]
    );
    adminUser = rows[0];
  } else {
    // Tenta validar com o usuário logado
    const [rows] = await pool.query<any>(
      'SELECT id, nome, email, senha_hash, role, tenant_id, ativo FROM users WHERE id = ?',
      [currentUserId]
    );
    adminUser = rows[0];
  }

  if (!adminUser || !adminUser.ativo) {
    return {
      ok: false,
      message: 'Usuário administrador não encontrado ou está inativo no sistema.',
    };
  }

  // Verifica se o papel é realmente de Administrador (Proprietário ou Gerente)
  if (!['owner', 'manager'].includes(adminUser.role)) {
    return {
      ok: false,
      message: 'Apenas usuários Administradores (Proprietário ou Gerente) possuem permissão para finalizar a Ordem de Serviço.',
    };
  }

  // Se for manager, verifica se tem acesso à loja da OS
  if (adminUser.role === 'manager') {
    const [tRows] = await pool.query<any>(
      'SELECT tenant_id FROM user_tenants WHERE user_id = ?',
      [adminUser.id]
    );
    const tenantIds: number[] = tRows.map((r: any) => Number(r.tenant_id));
    if (adminUser.tenant_id) {
      tenantIds.push(Number(adminUser.tenant_id));
    }
    if (tenantIds.length > 0 && !tenantIds.includes(orderTenantId)) {
      return {
        ok: false,
        message: 'O administrador informado não tem permissão para gerenciar a loja desta Ordem de Serviço.',
      };
    }
  }

  // Valida a senha usando bcrypt
  const passwordOk = await bcrypt.compare(password.trim(), adminUser.senha_hash);
  if (!passwordOk) {
    return {
      ok: false,
      message: 'Senha de administrador incorreta. Finalização de OS não autorizada.',
    };
  }

  return { ok: true, adminUser };
}

// ── helpers ────────────────────────────────────────────────────────────────

/**
 * Retorna o tenant_id que o usuário usa para CRIAR/ESCREVER.
 * Owner sem tenant_id definido usa o tenant do header X-Tenant-Id, senão 1.
 */
function writeTenantId(user: JwtPayload, req: Request): number {
  if (user.role === 'owner') {
    const h = Number(req.headers['x-tenant-id']);
    return h > 0 ? h : 1;
  }
  return user.tenantId ?? user.tenantIds[0] ?? 1;
}

/**
 * Monta a cláusula WHERE de tenant para leituras.
 * Retorna { clause: string; params: any[] }
 * - owner sem X-Tenant-Id: sem filtro (vê todos)
 * - owner com X-Tenant-Id: filtra pelo tenant do header
 * - outros: filtra pela lista de tenants permitidos
 */
function tenantWhereClause(
  user: JwtPayload,
  req: Request,
  existingWhere = false,
  column = 'o.tenant_id',
): { clause: string; params: any[] } {
  const prefix = existingWhere ? ' AND ' : ' WHERE ';
  const ids = allowedTenants(user); // null = owner sem restrição

  const headerTenant = Number(req.headers['x-tenant-id']);

  if (ids === null) {
    // owner
    if (headerTenant > 0) {
      return { clause: `${prefix}${column} = ?`, params: [headerTenant] };
    }
    return { clause: '', params: [] };
  }

  if (ids.length === 0) {
    return { clause: `${prefix}1=0`, params: [] };
  }

  // Se o usuário selecionou uma loja específica no frontend e tem acesso a ela:
  if (headerTenant > 0 && ids.includes(headerTenant)) {
    return { clause: `${prefix}${column} = ?`, params: [headerTenant] };
  }

  if (ids.length === 1) {
    return { clause: `${prefix}${column} = ?`, params: [ids[0]] };
  }
  return {
    clause: `${prefix}${column} IN (${ids.map(() => '?').join(',')})`,
    params: ids,
  };
}

async function assertOrderOpen(
  orderId: string,
  user: JwtPayload,
  req: Request,
  res: Response,
): Promise<boolean> {
  const [rows] = await pool.execute(
    'SELECT status, tenant_id, venda_controle FROM os_orders WHERE id = ?',
    [orderId],
  );
  const order = (rows as { status: string; tenant_id: number; venda_controle?: string | null }[])[0];
  if (!order) {
    res.status(404).json({ message: 'OS não encontrada' });
    return false;
  }

  // Verificar acesso ao tenant
  const allowed = allowedTenants(user);
  if (allowed !== null && !allowed.includes(order.tenant_id)) {
    res.status(403).json({ message: 'Sem acesso a esta OS' });
    return false;
  }

  if (order.venda_controle) {
    res.status(422).json({
      message: `Esta OS já foi finalizada no PDV (Venda #${order.venda_controle}) e está totalmente bloqueada contra alterações ou exclusão.`
    });
    return false;
  }

  if (order.status === 'closed') {
    res.status(422).json({ message: 'OS encerrada. Reabra a OS para realizar alterações.' });
    return false;
  }
  return true;
}

async function recalcTotal(orderId: string): Promise<number> {
  const [rows] = await pool.execute(
    `SELECT COALESCE(SUM(total), 0) AS items_t, COALESCE(SUM(labor_price), 0) AS labor_t
     FROM os_order_items WHERE order_id = ?`,
    [orderId],
  );
  const row = (rows as { items_t: string; labor_t: string }[])[0];
  const totalParts = row ? Number(row.items_t) : 0;
  const totalLabor = row ? Number(row.labor_t) : 0;
  const total = totalParts + totalLabor;
  await pool.execute(
    'UPDATE os_orders SET labor_amount = ?, total_amount = ?, updated_at = NOW() WHERE id = ? AND venda_controle IS NULL',
    [totalLabor, total, orderId],
  );
  return total;
}

async function fetchItems(orderId: string, tenantId = 1): Promise<Record<string, unknown>[]> {
  const [rows] = await pool.query(
    `SELECT oi.*, inst.sigla AS instalacao_sigla,
            COALESCE(pst.saldo, IF(? = 1, p.estoque, 0)) AS estoque,
            COALESCE(p.controla_estoque, 1) AS controla_estoque,
            m.nome AS cad_mecanico_nome
     FROM os_order_items oi
     LEFT JOIN instalacoes inst ON inst.id = oi.instalacao_id
     LEFT JOIN cad_produtos p ON p.id = oi.product_id
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     LEFT JOIN cad_mecanicos m ON m.id = oi.mecanico_id
     WHERE oi.order_id = ?
     ORDER BY oi.created_at`,
    [tenantId, tenantId, orderId],
  );

  const execMap = new Map<string, any[]>();
  try {
    const [execRows] = await pool.query<any>(
      `SELECT ex.*, m.nome AS mecanico_nome, m.apelido AS mecanico_apelido
       FROM os_item_executantes ex
       JOIN cad_mecanicos m ON m.id = ex.mecanico_id
       WHERE ex.order_id = ?
       ORDER BY ex.id ASC`,
      [orderId]
    );
    for (const e of (execRows as any[])) {
      const list = execMap.get(e.item_id) || [];
      list.push({
        id: e.id,
        itemId: e.item_id,
        orderId: e.order_id,
        mecanicoId: Number(e.mecanico_id),
        mecanicoNome: e.mecanico_apelido || e.mecanico_nome,
        tipoRateio: e.tipo_rateio,
        percentual: Number(e.percentual),
        valorBase: Number(e.valor_base),
        comissaoPct: Number(e.comissao_pct),
        comissaoValor: Number(e.comissao_valor),
        papel: e.papel,
      });
      execMap.set(e.item_id, list);
    }
  } catch (exErr) {
    // Tabela criada na migração
  }

  for (const r of (rows as any[])) {
    r.executantes = execMap.get(r.id) || [];
  }

  return rows as Record<string, unknown>[];
}

const PLATE_RE = /\b([A-Z]{3})[\-\s]?([0-9][A-Z0-9][0-9]{2})\b/i;

function stripPlate(nome: string): string {
  return String(nome || '').replace(PLATE_RE, '').replace(/\s+/g, ' ').trim();
}

function parseFormattedAddress(
  rawAddress?: string | null,
  explicit?: { bairro?: string | null; cidade?: string | null; uf?: string | null },
): { endereco: string | null; bairro: string | null; cidade: string | null; uf: string | null } {
  const raw = fixMojibake(rawAddress ?? '').replace(/\s+/g, ' ').trim();
  const expBairro = fixMojibakeNullable(explicit?.bairro);
  const expCidade = fixMojibakeNullable(explicit?.cidade);
  const expUf = explicit?.uf ? fixMojibake(explicit.uf).trim().toUpperCase().slice(0, 2) : null;

  if (expBairro || expCidade || expUf) {
    return {
      endereco: raw || null,
      bairro: expBairro || null,
      cidade: expCidade || null,
      uf: expUf || null,
    };
  }

  if (!raw) {
    return { endereco: null, bairro: null, cidade: null, uf: null };
  }

  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    // Padrão: "Belo Horizonte - MG" ou "Belo Horizonte / MG"
    const cityUfMatch = /^(.+?)\s*[-/]\s*([A-Za-z]{2})$/.exec(last);
    if (cityUfMatch) {
      const cidade = cityUfMatch[1].trim();
      const uf = cityUfMatch[2].toUpperCase();
      parts.pop();

      let bairro: string | null = null;
      if (parts.length >= 2) {
        const candidateBairro = parts[parts.length - 1];
        // Evita confundir número do imóvel (ex: "123", "S/N", "KM 5") com bairro
        if (!/^(s\/?n|km\s*\d+|\d+[a-z]?)$/i.test(candidateBairro)) {
          bairro = candidateBairro;
          parts.pop();
        }
      }

      const endereco = parts.join(', ').trim() || null;
      return {
        endereco,
        bairro,
        cidade: cidade || null,
        uf: uf || null,
      };
    }
  }

  return { endereco: raw, bairro: null, cidade: null, uf: null };
}

function buildNomeClienteComPlaca(name?: string | null, _plate?: string | null): string | null {
  // Mantém cad_clientes.nome_cliente apenas com o nome limpo, sem concatenar a placa
  const cleanName = stripPlate(fixMojibake(name ?? '')).trim();
  if (!cleanName) return null;
  return cleanName.slice(0, 60);
}

async function syncCadCliente(params: {
  clientId: number;
  name?: string | null;
  phone?: string | null;
  document?: string | null;
  cep?: string | null;
  address?: string | null;
  bairro?: string | null;
  cidade?: string | null;
  uf?: string | null;
  plate?: string | null;
  model?: string | null;
}) {
  const nomeComPlaca = buildNomeClienteComPlaca(params.name, params.plate);
  const phone = params.phone ? String(params.phone).trim() : null;
  const doc = params.document ? String(params.document).trim() : null;
  const cep = params.cep ? String(params.cep).trim() : null;
  const model = params.model ? fixMojibake(params.model).trim().slice(0, 255) : null;
  const parsed = parseFormattedAddress(params.address, {
    bairro: params.bairro,
    cidade: params.cidade,
    uf: params.uf,
  });

  await pool.execute(
    `UPDATE cad_clientes
     SET nome_cliente          = COALESCE(NULLIF(?, ''), nome_cliente),
         telefone              = COALESCE(NULLIF(?, ''), telefone),
         celular               = COALESCE(NULLIF(?, ''), celular),
         cpf_cnpj              = COALESCE(NULLIF(?, ''), cpf_cnpj),
         cep                   = COALESCE(NULLIF(?, ''), cep),
         endereco              = COALESCE(NULLIF(?, ''), endereco),
         bairro                = COALESCE(NULLIF(?, ''), bairro),
         cidade                = COALESCE(NULLIF(?, ''), cidade),
         uf                    = COALESCE(NULLIF(?, ''), uf),
         inf_adicional         = COALESCE(NULLIF(?, ''), inf_adicional),
         data_ultima_alteracao = CURDATE()
     WHERE id = ?`,
    [
      nomeComPlaca,
      phone,
      phone,
      doc,
      cep,
      parsed.endereco,
      parsed.bairro,
      parsed.cidade,
      parsed.uf,
      model,
      params.clientId,
    ]
  );
}

function formatOrder(order: Record<string, unknown>, items: Record<string, unknown>[]) {
  const clientCep = (order.client_cep as string) || (order.cep as string) || null;
  const rawAddress = (order.client_address as string) || (order.endereco as string) || null;
  const clientAddress = fixMojibakeNullable(rawAddress);

  return {
    id: order.id,
    tenantId: Number(order.tenant_id),
    vehicle: {
      plate: order.plate,
      model: fixMojibake(order.model),
      mileage: order.mileage,
    },
    client: {
      id: order.client_id ? Number(order.client_id) : null,
      name: fixMojibake(order.client_name),
      phone: (order.client_phone as string) || '',
      document: (order.client_document as string) || null,
      cep: clientCep,
      address: clientAddress,
    },
    cep: clientCep,
    endereco: clientAddress,
    status: order.status,
    vendaControle: (order.venda_controle as string | null) ?? null,
    mecanicoId: order.mecanico_id ? Number(order.mecanico_id) : null,
    mecanicoNome: (order.mecanico_nome as string | null) ?? null,
    auxiliarId: order.auxiliar_id ? Number(order.auxiliar_id) : null,
    auxiliarNome: (order.auxiliar_nome as string | null) ?? null,
    items: items.map(i => ({
      id: i.id,
      productId: i.product_id ? Number(i.product_id) : null,
      code: i.code,
      description: i.description,
      type: i.type,
      quantity: Number(i.quantity),
      unitPrice: Number(i.unit_price),
      laborPrice: Number(i.labor_price ?? 0),
      total: Number(i.total),
      instalacaoId: i.instalacao_id ? Number(i.instalacao_id) : null,
      instalacaoSigla: (i.instalacao_sigla as string | null) ?? null,
      stock: i.estoque !== null && i.estoque !== undefined ? Number(i.estoque) : null,
      controlaEstoque: i.controla_estoque !== null && i.controla_estoque !== undefined ? Number(i.controla_estoque) === 1 : true,
      mecanicoId: i.mecanico_id ? Number(i.mecanico_id) : null,
      mecanicoNome: (i.mecanico_nome as string) || (i.cad_mecanico_nome as string) || null,
      comissaoPct: i.comissao_pct !== null && i.comissao_pct !== undefined ? Number(i.comissao_pct) : null,
      comissaoValor: i.comissao_valor !== null && i.comissao_valor !== undefined ? Number(i.comissao_valor) : null,
      executantes: (i.executantes as any[]) || [],
    })),
    laborAmount: Number(order.labor_amount ?? 0),
    totalAmount: Number(order.total_amount),
    discountAmount: Number(order.discount_amount ?? 0),
    finalizadoPorId: order.finalizado_por_id ? Number(order.finalizado_por_id) : null,
    finalizadoPorNome: (order.finalizado_por_nome as string | null) ?? null,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    closedAt: order.closed_at ?? null,
  };
}

// ── GET /orders ─────────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const { search, status, mecanico_id } = req.query as { search?: string; status?: string; mecanico_id?: string };
  const user = req.user!;

  try {
    await ensureOperationalMecanicosSync(pool);

    const whereParts: string[] = [];
    const params: any[] = [];

    if (search?.trim()) {
      const clean = search.replace(/[-\s]/g, '').toUpperCase();
      const term = `%${search.trim()}%`;
      whereParts.push(`(
        REPLACE(REPLACE(UPPER(o.plate), '-', ''), ' ', '') LIKE ?
        OR UPPER(o.model) LIKE ?
        OR UPPER(COALESCE(o.client_name, '')) LIKE ?
        OR COALESCE(o.client_phone, '') LIKE ?
        OR UPPER(COALESCE(o.mecanico_nome, '')) LIKE ?
        OR UPPER(o.id) LIKE ?
      )`);
      params.push(`%${clean}%`, term, term, term, term, term);
    }

    if (status?.trim()) {
      whereParts.push('o.status = ?');
      params.push(status.trim());
    }

    if (mecanico_id === 'sem_mecanico' || req.query.sem_mecanico === '1' || req.query.sem_mecanico === 'true') {
      whereParts.push('(o.mecanico_id IS NULL OR o.mecanico_id = 0)');
    } else if (mecanico_id && Number(mecanico_id) > 0) {
      whereParts.push('(o.mecanico_id = ? OR o.auxiliar_id = ? OR EXISTS (SELECT 1 FROM os_order_items oi WHERE oi.order_id = o.id AND oi.mecanico_id = ?))');
      params.push(Number(mecanico_id), Number(mecanico_id), Number(mecanico_id));
    }

    const { clause: tenantClause, params: tenantParams } = tenantWhereClause(
      user, req, whereParts.length > 0, 'o.tenant_id'
    );
    // Se não tem busca, tenantClause já traz o WHERE; se tem busca, traz o AND
    const whereStr = whereParts.length > 0
      ? ` WHERE ${whereParts.join(' AND ')}${tenantClause}`
      : tenantClause;

    const hasFilter = Boolean(status?.trim() || search?.trim());
    const orderByClause = hasFilter
      ? 'ORDER BY o.created_at DESC LIMIT 500'
      : "ORDER BY CASE WHEN o.status IN ('open', 'in_progress', 'quote') THEN 0 ELSE 1 END, o.created_at DESC LIMIT 1000";

    const sql = `
      SELECT o.*
      FROM os_orders o
      ${whereStr}
      ${orderByClause}
    `;
    const [rows] = await pool.execute(sql, [...params, ...tenantParams]);

    res.json(
      (rows as Record<string, unknown>[]).map((o) => {
        const clientCep = (o.client_cep as string) || (o.cep as string) || null;
        const clientAddress = (o.client_address as string) || (o.endereco as string) || null;

        return {
          id: o.id,
          tenantId: Number(o.tenant_id),
          vehicle: { plate: o.plate, model: o.model, mileage: o.mileage },
          client: {
            id: o.client_id ? Number(o.client_id) : null,
            name: (o.client_name as string) || '',
            phone: (o.client_phone as string) || '',
            document: (o.client_document as string) || null,
            cep: clientCep,
            address: clientAddress,
          },
          cep: clientCep,
          endereco: clientAddress,
          status: o.status,
          vendaControle: (o.venda_controle as string | null) ?? null,
        mecanicoId: o.mecanico_id ? Number(o.mecanico_id) : null,
        mecanicoNome: (o.mecanico_nome as string | null) ?? null,
        auxiliarId: o.auxiliar_id ? Number(o.auxiliar_id) : null,
        auxiliarNome: (o.auxiliar_nome as string | null) ?? null,
        laborAmount: Number(o.labor_amount ?? 0),
        totalAmount: Number(o.total_amount),
        discountAmount: Number(o.discount_amount ?? 0),
        createdAt: o.created_at,
        updatedAt: o.updated_at,
        closedAt: o.closed_at ?? null,
      };
    }),
  );
  } catch (err) {
    console.error('GET /orders error:', err);
    res.status(500).json({ message: 'Erro ao listar OS' });
  }
});

// ── GET /orders/lookup-plate/:plate ──────────────────────────────────────────

router.get('/lookup-plate/:plate', async (req: Request, res: Response) => {
  const rawPlate = String(req.params.plate ?? '');
  const cleanPlate = rawPlate.replace(/[-\s]/g, '').toUpperCase();

  // Uma placa veicular no Brasil possui exatamente 7 caracteres (padrão tradicional AAA9999 ou Mercosul AAA9A99)
  if (cleanPlate.length !== 7 || !/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(cleanPlate)) {
    res.json({ found: false });
    return;
  }

  try {
    // 1. Tenta buscar na última OS gravada (correspondência exata da placa)
    const [orders] = await pool.execute<any[]>(
      `SELECT plate, model, mileage, client_id, client_name, client_phone, client_document, client_cep, client_address
       FROM os_orders
       WHERE REPLACE(REPLACE(UPPER(plate), '-', ''), ' ', '') = ?
       ORDER BY created_at DESC
       LIMIT 1`,
      [cleanPlate]
    );
    const lastOrder = (orders as any[])[0];

    // 2. Tenta buscar o cadastro atualizado do cliente em cad_clientes:
    //    Primeiro pelo client_id vinculado à última OS; se não houver, pela placa completa no nome_cliente.
    let clientRow: any = null;
    if (lastOrder?.client_id) {
      const [byIdRows] = await pool.execute<any[]>(
        `SELECT id, nome_cliente, telefone, celular, cpf_cnpj, inf_adicional, cep, endereco, bairro, cidade, uf
         FROM cad_clientes
         WHERE id = ? AND inativo = 0
         LIMIT 1`,
        [Number(lastOrder.client_id)]
      );
      clientRow = (byIdRows as any[])[0] ?? null;
    }

    if (!clientRow) {
      const [clients] = await pool.execute<any[]>(
        `SELECT id, nome_cliente, telefone, celular, cpf_cnpj, inf_adicional, cep, endereco, bairro, cidade, uf
         FROM cad_clientes
         WHERE inativo = 0 AND (
           REPLACE(REPLACE(UPPER(nome_cliente), '-', ''), ' ', '') LIKE ?
         )
         ORDER BY id DESC
         LIMIT 1`,
        [`%${cleanPlate}%`]
      );
      clientRow = (clients as any[])[0] ?? null;
    }

    if (!lastOrder && !clientRow) {
      res.json({ found: false });
      return;
    }

    const cleanClientName = clientRow
      ? fixMojibake(stripPlate(clientRow.nome_cliente) || clientRow.nome_cliente)
      : '';
    const cleanClientPhone = clientRow
      ? clientRow.celular || clientRow.telefone || ''
      : '';
    const cleanClientDoc = clientRow
      ? clientRow.cpf_cnpj || ''
      : '';
    const cleanClientCep = clientRow
      ? clientRow.cep || ''
      : '';
    const cleanClientAddress = clientRow
      ? [
          fixMojibakeNullable(clientRow.endereco),
          fixMojibakeNullable(clientRow.bairro),
          clientRow.cidade && clientRow.uf
            ? `${fixMojibake(clientRow.cidade)} - ${fixMojibake(clientRow.uf)}`
            : (fixMojibakeNullable(clientRow.cidade) || fixMojibakeNullable(clientRow.uf)),
        ].filter(Boolean).join(', ')
      : '';

    // Prioriza sempre o cadastro atualizado em cad_clientes; usa dados da última OS apenas como fallback
    const resolvedClient = {
      id: clientRow?.id ?? lastOrder?.client_id ?? null,
      name: fixMojibake(cleanClientName || lastOrder?.client_name || ''),
      phone: cleanClientPhone || lastOrder?.client_phone || '',
      document: cleanClientDoc || lastOrder?.client_document || '',
      cep: cleanClientCep || lastOrder?.client_cep || '',
      address: fixMojibake(cleanClientAddress || lastOrder?.client_address || ''),
    };

    const resolvedVehicle = {
      plate: lastOrder?.plate || rawPlate.toUpperCase(),
      model: lastOrder?.model || clientRow?.inf_adicional || '',
      mileage: lastOrder?.mileage ? Number(lastOrder.mileage) : 0,
    };

    res.json({
      found: true,
      vehicle: resolvedVehicle,
      client: resolvedClient,
      source: lastOrder ? (clientRow ? 'os_and_cad_clientes' : 'os') : 'cad_clientes',
    });
  } catch (err) {
    console.error('GET /orders/lookup-plate error:', err);
    res.status(500).json({ message: 'Erro ao consultar placa' });
  }
});

// ── GET /orders/administradores ─────────────────────────────────────────────
// Lista os administradores ativos (owner e manager) para autorização de finalização
router.get('/administradores', async (req: Request, res: Response) => {
  try {
    const tenantId = req.query.tenantId ? Number(req.query.tenantId) : null;
    let query = `
      SELECT u.id, u.nome, u.email, u.role, u.tenant_id
      FROM users u
      WHERE u.ativo = 1 AND u.role IN ('owner', 'manager')
    `;
    const params: any[] = [];
    if (tenantId && tenantId > 0) {
      query += ` AND (u.role = 'owner' OR u.tenant_id = ? OR u.id IN (SELECT user_id FROM user_tenants WHERE tenant_id = ?))`;
      params.push(tenantId, tenantId);
    }
    query += ` ORDER BY FIELD(u.role, 'owner', 'manager'), u.nome ASC`;
    const [rows] = await pool.query<any>(query, params);
    res.json(rows.map((u: any) => ({
      id: u.id,
      nome: u.nome,
      email: u.email,
      role: u.role,
      roleLabel: u.role === 'owner' ? 'Proprietário / Super Admin' : 'Gerente / Administrador',
    })));
  } catch (err) {
    console.error('GET /orders/administradores error:', err);
    res.status(500).json({ message: 'Erro ao buscar administradores' });
  }
});

// ── POST /orders ────────────────────────────────────────────────────────────

router.post('/', async (req: Request, res: Response) => {
  const {
    vehicle,
    client,
    status = 'open',
    mecanicoId,
    auxiliarId,
  } = req.body as {
    vehicle?: { plate?: string; model?: string; mileage?: number };
    client?: {
      id?: number | null;
      name?: string;
      phone?: string;
      document?: string;
      cep?: string;
      address?: string;
      endereco?: string;
    };
    status?: string;
    mecanicoId?: number | null;
    auxiliarId?: number | null;
  };

  if (!vehicle?.plate || !vehicle?.model || vehicle?.mileage === undefined) {
    res.status(400).json({ message: 'Dados do veículo obrigatórios (plate, model, mileage)' });
    return;
  }

  let clientName = String(client?.name ?? '').trim();
  let clientPhone = String(client?.phone ?? '').trim();
  let clientDoc = client?.document ? String(client.document).trim() : null;
  let clientCep = client?.cep ? String(client.cep).trim() : null;
  let clientAddress = client?.address ? String(client.address).trim() : (client?.endereco ? String(client.endereco).trim() : null);
  let finalClientId: number | null = client?.id ? Number(client.id) : null;

  // Se o cliente foi enviado pelo novo frontend, valida obrigatoriedade
  if (client && client.name !== undefined) {
    if (!clientName) {
      res.status(400).json({ message: 'Nome completo do cliente é obrigatório' });
      return;
    }
    if (!clientPhone || clientPhone.replace(/\D/g, '').length < 8) {
      res.status(400).json({ message: 'Número de telefone / WhatsApp do cliente é obrigatório' });
      return;
    }
  } else {
    // Compatibilidade com versões do app mobile anteriores ao rebuild:
    // Tenta resolver cliente automaticamente pela placa (somente placa válida completa de 7 caracteres)
    const cleanPlate = vehicle.plate.replace(/[-\s]/g, '').toUpperCase();
    if (cleanPlate.length === 7 && /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(cleanPlate)) {
      try {
        const [cRows] = await pool.query<any>(
          `SELECT id, nome_cliente, telefone, celular, cpf_cnpj, inf_adicional
           FROM cad_clientes
           WHERE inativo = 0 AND (
             REPLACE(REPLACE(UPPER(nome_cliente), '-', ''), ' ', '') LIKE ?
           )
           LIMIT 1`,
          [`%${cleanPlate}%`]
        );
        if (cRows.length > 0) {
          finalClientId = Number(cRows[0].id);
          clientName = stripPlate(cRows[0].nome_cliente) || cRows[0].nome_cliente;
          clientPhone = cRows[0].celular || cRows[0].telefone || '';
          clientDoc = cRows[0].cpf_cnpj || null;
        } else {
          clientName = `Cliente ${vehicle.plate.toUpperCase()}`;
          clientPhone = '';
        }
      } catch {
        clientName = `Cliente ${vehicle.plate.toUpperCase()}`;
        clientPhone = '';
      }
    } else {
      clientName = `Cliente ${vehicle.plate.toUpperCase()}`;
      clientPhone = '';
    }
  }

  const allowedStatus = ['quote', 'open', 'in_progress', 'closed'];
  const finalStatus = allowedStatus.includes(status) ? status : 'open';
  const tenantId = writeTenantId(req.user!, req);

  try {
    const id  = crypto.randomUUID();
    const now = new Date().toISOString();

    let finalClientId: number | null = client?.id ? Number(client.id) : null;

    // Sincroniza / cadastra em cad_clientes
    try {
      if (finalClientId && finalClientId > 0) {
        // Atualiza cliente existente com os dados validados
        await syncCadCliente({
          clientId: finalClientId,
          name: clientName,
          phone: clientPhone,
          document: clientDoc,
          cep: clientCep,
          address: clientAddress,
          plate: vehicle.plate,
          model: vehicle.model,
        });
        await pool.query(
          'INSERT IGNORE INTO cliente_tenant (cliente_id, tenant_id) VALUES (?, ?)',
          [finalClientId, tenantId]
        ).catch(() => {});
      } else {
        // Tenta localizar por documento ou telefone
        const cleanDoc = clientDoc ? clientDoc.replace(/\D/g, '') : '';
        const cleanTel = clientPhone.replace(/\D/g, '');
        let existingClient: any = null;

        if (cleanDoc.length === 11 || cleanDoc.length === 14) {
          const [rows] = await pool.query<any>(
            `SELECT id FROM cad_clientes
             WHERE inativo = 0 AND REPLACE(REPLACE(REPLACE(COALESCE(cpf_cnpj, ''), '.', ''), '-', ''), '/', '') = ?
             LIMIT 1`,
            [cleanDoc]
          );
          if (rows.length > 0) existingClient = rows[0];
        }

        if (!existingClient && cleanTel.length >= 8) {
          const [rows] = await pool.query<any>(
            `SELECT id FROM cad_clientes
             WHERE inativo = 0 AND (
               REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(telefone, ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE ?
               OR REPLACE(REPLACE(REPLACE(REPLACE(COALESCE(celular, ''), '-', ''), ' ', ''), '(', ''), ')', '') LIKE ?
             )
             LIMIT 1`,
            [`%${cleanTel.slice(-8)}%`, `%${cleanTel.slice(-8)}%`]
          );
          if (rows.length > 0) existingClient = rows[0];
        }

        if (!existingClient && vehicle.plate) {
          const cleanP = vehicle.plate.replace(/[-\s]/g, '').toUpperCase();
          if (cleanP.length === 7) {
            const [rows] = await pool.query<any>(
              `SELECT id FROM cad_clientes
               WHERE inativo = 0 AND REPLACE(REPLACE(UPPER(nome_cliente), '-', ''), ' ', '') LIKE ?
               LIMIT 1`,
              [`%${cleanP}%`]
            );
            if (rows.length > 0) existingClient = rows[0];
          }
        }

        if (!existingClient && clientName && clientName.trim().length >= 5) {
          const [rows] = await pool.query<any>(
            `SELECT id FROM cad_clientes
             WHERE inativo = 0 AND UPPER(TRIM(nome_cliente)) = UPPER(TRIM(?))
             LIMIT 1`,
            [clientName.trim()]
          );
          if (rows.length > 0) existingClient = rows[0];
        }

        if (existingClient) {
          finalClientId = Number(existingClient.id);
          await syncCadCliente({
            clientId: finalClientId,
            name: clientName,
            phone: clientPhone,
            document: clientDoc,
            cep: clientCep,
            address: clientAddress,
            plate: vehicle.plate,
            model: vehicle.model,
          });
          await pool.query(
            'INSERT IGNORE INTO cliente_tenant (cliente_id, tenant_id) VALUES (?, ?)',
            [finalClientId, tenantId]
          ).catch(() => {});
        } else {
          // Cria novo cliente no cad_clientes
          const rawNome = buildNomeClienteComPlaca(clientName, vehicle.plate) || `${clientName} ${vehicle.plate.toUpperCase()}`.slice(0, 60);
          const parsedAddr = parseFormattedAddress(clientAddress);
          const [insResult] = await pool.query<any>(
            `INSERT INTO cad_clientes (nome_cliente, telefone, celular, cpf_cnpj, cep, endereco, bairro, cidade, uf, inf_adicional, inativo, data_cadastro)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURDATE())`,
            [
              rawNome,
              clientPhone,
              clientPhone,
              clientDoc,
              clientCep || null,
              parsedAddr.endereco || null,
              parsedAddr.bairro || null,
              parsedAddr.cidade || null,
              parsedAddr.uf || null,
              vehicle.model.slice(0, 255),
            ]
          );
          finalClientId = insResult.insertId;
          await pool.query(
            'INSERT IGNORE INTO cliente_tenant (cliente_id, tenant_id) VALUES (?, ?)',
            [finalClientId, tenantId]
          ).catch(() => {});
        }
      }
    } catch (cErr) {
      console.error('Erro ao sincronizar cliente em cad_clientes:', cErr);
    }

    let finalMecId: number | null = (mecanicoId && Number(mecanicoId) > 0) ? Number(mecanicoId) : null;
    let finalMecNome: string | null = null;
    if (!finalMecId && req.user?.mecanicoId) {
      finalMecId = Number(req.user.mecanicoId);
      finalMecNome = req.user.mecanicoNome ?? null;
    }
    if (finalMecId) {
      const [[mecRow]] = await pool.execute<any>('SELECT nome, apelido FROM cad_mecanicos WHERE id = ?', [finalMecId]);
      if (mecRow) finalMecNome = mecRow.apelido || mecRow.nome;
    }

    let finalAuxId: number | null = (auxiliarId && Number(auxiliarId) > 0) ? Number(auxiliarId) : null;
    let finalAuxNome: string | null = null;
    if (finalAuxId) {
      const [[auxRow]] = await pool.execute<any>('SELECT nome, apelido FROM cad_mecanicos WHERE id = ?', [finalAuxId]);
      if (auxRow) finalAuxNome = auxRow.apelido || auxRow.nome;
    }

    await pool.execute(
      `INSERT INTO os_orders
         (id, plate, model, mileage, status, total_amount, tenant_id, client_id, client_name, client_phone, client_document, client_cep, client_address, mecanico_id, mecanico_nome, auxiliar_id, auxiliar_nome)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        vehicle.plate.toUpperCase(),
        vehicle.model,
        vehicle.mileage,
        finalStatus,
        tenantId,
        finalClientId,
        clientName,
        clientPhone,
        clientDoc,
        clientCep || null,
        clientAddress || null,
        finalMecId,
        finalMecNome,
        finalAuxId,
        finalAuxNome,
      ],
    );

    res.status(201).json({
      id,
      tenantId,
      vehicle: { plate: vehicle.plate.toUpperCase(), model: vehicle.model, mileage: vehicle.mileage },
      client: {
        id: finalClientId,
        name: clientName,
        phone: clientPhone,
        document: clientDoc,
        cep: clientCep || null,
        address: clientAddress || null,
      },
      cep: clientCep || null,
      endereco: clientAddress || null,
      status: finalStatus,
      vendaControle: null,
      mecanicoId: finalMecId,
      mecanicoNome: finalMecNome,
      auxiliarId: finalAuxId,
      auxiliarNome: finalAuxNome,
      items: [],
      totalAmount: 0,
      laborAmount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
    });
  } catch (err) {
    console.error('POST /orders error:', err);
    res.status(500).json({ message: 'Erro ao criar OS' });
  }
});

// ── GET /orders/:id ─────────────────────────────────────────────────────────

router.get('/:id', async (req: Request, res: Response) => {
  const user = req.user!;
  try {
    const [orders] = await pool.execute(
      `SELECT o.*
       FROM os_orders o
       WHERE o.id = ?`,
      [req.params.id],
    );
    const order = (orders as Record<string, unknown>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    // Verificar acesso ao tenant
    const allowed = allowedTenants(user);
    if (allowed !== null && !allowed.includes(Number(order.tenant_id))) {
      res.status(403).json({ message: 'Sem acesso a esta OS' });
      return;
    }

    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('GET /orders/:id error:', err);
    res.status(500).json({ message: 'Erro ao buscar OS' });
  }
});

interface ExecutanteInput {
  mecanicoId: number;
  tipoRateio?: 'PERCENTUAL' | 'VALOR_FIXO';
  percentual?: number;
  valorBase?: number;
  papel?: 'titular' | 'auxiliar' | string;
}

async function saveItemExecutantes(
  orderId: string,
  itemId: string,
  itemType: string,
  totalItem: number,
  laborPrice: number,
  executantes: ExecutanteInput[]
): Promise<any[]> {
  await pool.execute('DELETE FROM os_item_executantes WHERE item_id = ?', [itemId]).catch(() => {});

  if (!executantes || !Array.isArray(executantes) || executantes.length === 0) return [];

  const isServico = itemType === 'service';
  const baseCalculo = Number(((Number(totalItem) || 0) + (Number(laborPrice) || 0)).toFixed(2));

  let totalComissaoItem = 0;
  let firstMecId: number | null = null;
  let firstMecNome: string | null = null;
  const salvos: any[] = [];

  for (let idx = 0; idx < executantes.length; idx++) {
    const ex = executantes[idx];
    const mecId = Number(ex.mecanicoId);
    if (!mecId || mecId <= 0) continue;

    const [[mec]] = await pool.query<any>(
      'SELECT nome, apelido, comissao_servico_pct, comissao_peca_pct FROM cad_mecanicos WHERE id = ?',
      [mecId]
    );
    if (!mec) continue;

    const nome = mec.apelido || mec.nome;
    if (!firstMecId) {
      firstMecId = mecId;
      firstMecNome = nome;
    }

    const tipoRateio = ex.tipoRateio === 'VALOR_FIXO' ? 'VALOR_FIXO' : 'PERCENTUAL';
    let valorBase = 0;
    let pctRateio = 0;

    if (tipoRateio === 'VALOR_FIXO') {
      valorBase = Number(ex.valorBase || 0);
      pctRateio = baseCalculo > 0 ? (valorBase / baseCalculo) * 100 : 0;
    } else {
      pctRateio = Number(ex.percentual || 0);
      valorBase = (baseCalculo * pctRateio) / 100;
    }

    const comissaoPct = isServico
      ? Number(mec.comissao_servico_pct || 0)
      : Number(mec.comissao_peca_pct || 0);
    const comissaoValor = comissaoPct > 0 ? (valorBase * comissaoPct) / 100 : 0;
    totalComissaoItem += comissaoValor;

    const papel = ex.papel || (idx === 0 ? 'titular' : 'auxiliar');

    const [ins] = await pool.execute<any>(
      `INSERT INTO os_item_executantes
         (item_id, order_id, mecanico_id, tipo_rateio, percentual, valor_base, comissao_pct, comissao_valor, papel)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemId, orderId, mecId, tipoRateio, pctRateio, valorBase, comissaoPct, comissaoValor, papel]
    );

    salvos.push({
      id: ins.insertId,
      itemId,
      orderId,
      mecanicoId: mecId,
      mecanicoNome: nome,
      tipoRateio,
      percentual: pctRateio,
      valorBase,
      comissaoPct,
      comissaoValor,
      papel,
    });
  }

  if (firstMecId) {
    await pool.execute(
      'UPDATE os_order_items SET mecanico_id = ?, mecanico_nome = ?, comissao_valor = ? WHERE id = ?',
      [firstMecId, firstMecNome, totalComissaoItem, itemId]
    );
  }

  return salvos;
}

async function syncExecutantesValues(
  orderId: string,
  itemId: string,
  itemType: string,
  totalItem: number,
  laborPrice: number
): Promise<void> {
  const [execs] = await pool.query<any>(
    'SELECT * FROM os_item_executantes WHERE item_id = ?',
    [itemId]
  ).catch(() => [[]]);
  if (!execs || (execs as any[]).length === 0) return;

  const isServico = itemType === 'service';
  const baseCalculo = Number(((Number(totalItem) || 0) + (Number(laborPrice) || 0)).toFixed(2));

  let totalComissao = 0;
  for (const ex of (execs as any[])) {
    let valorBase = Number(ex.valor_base);
    let pctRateio = Number(ex.percentual);

    if (ex.tipo_rateio === 'PERCENTUAL') {
      valorBase = (baseCalculo * pctRateio) / 100;
    } else {
      pctRateio = baseCalculo > 0 ? (valorBase / baseCalculo) * 100 : 0;
    }
    const comissaoPct = Number(ex.comissao_pct);
    const comissaoValor = comissaoPct > 0 ? (valorBase * comissaoPct) / 100 : 0;
    totalComissao += comissaoValor;

    await pool.execute(
      'UPDATE os_item_executantes SET valor_base = ?, percentual = ?, comissao_valor = ? WHERE id = ?',
      [valorBase, pctRateio, comissaoValor, ex.id]
    );
  }

  await pool.execute(
    'UPDATE os_order_items SET comissao_valor = ? WHERE id = ?',
    [totalComissao, itemId]
  );
}

// ── POST /orders/:id/items ──────────────────────────────────────────────────

router.post('/:id/items', async (req: Request, res: Response) => {
  const { catalogItemId, quantity = 1, unitPrice: overridePrice, laborPrice = 0, instalacaoId, mecanicoId, executantes, adminPassword, adminUserId, adminEmail } = req.body as {
    catalogItemId?: number | string;
    quantity?: number;
    unitPrice?: number;
    laborPrice?: number;
    instalacaoId?: number;
    mecanicoId?: number | null;
    executantes?: ExecutanteInput[];
    adminPassword?: string;
    adminUserId?: number;
    adminEmail?: string;
  };

  if (!catalogItemId) {
    res.status(400).json({ message: 'catalogItemId obrigatório' });
    return;
  }

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [products] = await pool.execute(
      `SELECT
         p.id,
         COALESCE(NULLIF(TRIM(p.cod_barra), ''), CONCAT('ID', LPAD(p.id, 6, '0'))) AS code,
         CONVERT(p.nome_produto USING utf8mb4) AS description,
         CASE WHEN COALESCE(t.is_service, 0) = 1 OR p.id_tipo IN (2, 9) THEN 'service' ELSE 'part' END AS type,
         CAST(p.vr_venda AS DECIMAL(18,4)) AS unit_price
       FROM cad_produtos p
       LEFT JOIN cad_produtos_tipo t ON t.id = p.id_tipo
       WHERE p.id = ?`,
      [catalogItemId],
    );

    const product = (products as Record<string, unknown>[])[0];
    if (!product) { res.status(404).json({ message: 'Produto não encontrado no catálogo' }); return; }

    // Verifica instalações obrigatórias
    const [instRows] = await pool.execute(
      'SELECT instalacao_id FROM produto_instalacao WHERE produto_id = ?',
      [product.id as any],
    );
    const validInstIds = (instRows as { instalacao_id: number }[]).map(r => r.instalacao_id);
    if (validInstIds.length > 0 && !instalacaoId) {
      res.status(400).json({ message: 'Selecione uma instalação para este produto' });
      return;
    }
    if (instalacaoId && !validInstIds.includes(Number(instalacaoId))) {
      res.status(400).json({ message: 'Instalação inválida para este produto' });
      return;
    }

    const itemId    = crypto.randomUUID();
    const qty       = Number(quantity);
    const catalogUnitPrice = Number(product.unit_price);
    const unitPrice = (overridePrice !== undefined && Number(overridePrice) > 0)
      ? Number(overridePrice)
      : catalogUnitPrice;

    // Bloqueia alteração livre de preço de peça na inclusão para perfis que não sejam Gerente/Administrador
    const isPart = String(product.type) !== 'service';
    const userRole = String((req.user as JwtPayload)?.role || '').toLowerCase();
    const isManagerOrAdmin = ['owner', 'manager', 'admin'].includes(userRole);
    if (isPart && !isManagerOrAdmin && Math.abs(unitPrice - catalogUnitPrice) > 0.009) {
      const [[ordTenantRow]] = await pool.execute<any>(
        'SELECT tenant_id FROM os_orders WHERE id = ?',
        [req.params.id]
      );
      const authResult = await verifyAdminPassword({
        password: adminPassword,
        adminUserId,
        adminEmail,
        currentUserId: Number((req.user as JwtPayload)?.userId || 0),
        orderTenantId: Number(ordTenantRow?.tenant_id || 1),
      });
      if (!authResult.ok) {
        res.status(403).json({
          message: authResult.message || 'Alteração de preço de peça exige senha de Gerente ou Administrador.',
        });
        return;
      }
    }

    const total     = qty * unitPrice;
    const lp        = Number(laborPrice) >= 0 ? Number(laborPrice) : 0;
    const instId    = instalacaoId ?? null;

    // Busca a sigla da instalação selecionada (se houver)
    let instalacaoSigla: string | null = null;
    if (instId) {
      const [[instRow]] = await pool.execute<any>(
        'SELECT sigla FROM instalacoes WHERE id = ?', [instId]
      );
      instalacaoSigla = instRow?.sigla ?? null;
    }

    // Identificação do mecânico responsável (enviado ou herdado da OS)
    let finalMecId: number | null = (mecanicoId !== undefined && mecanicoId !== null && Number(mecanicoId) > 0)
      ? Number(mecanicoId)
      : null;
    let finalMecNome: string | null = null;
    let comissaoPct: number | null = null;
    let comissaoValor: number | null = null;

    if (!finalMecId) {
      const [[ordRow]] = await pool.execute<any>(
        'SELECT mecanico_id, mecanico_nome FROM os_orders WHERE id = ?',
        [req.params.id]
      );
      if (ordRow?.mecanico_id) {
        finalMecId = Number(ordRow.mecanico_id);
        finalMecNome = ordRow.mecanico_nome ?? null;
      }
    }

    if (finalMecId) {
      const [[mecRow]] = await pool.execute<any>(
        'SELECT nome, comissao_servico_pct, comissao_peca_pct FROM cad_mecanicos WHERE id = ?',
        [finalMecId]
      );
      if (mecRow) {
        finalMecNome = mecRow.nome;
        const isServ = product.type === 'service';
        const pct = isServ ? Number(mecRow.comissao_servico_pct || 0) : Number(mecRow.comissao_peca_pct || 0);
        comissaoPct = pct;
        const base = isServ ? (total + lp) : total;
        comissaoValor = pct > 0 ? (base * pct) / 100 : 0;
      }
    }

    // Se o mesmo produto com a mesma instalação e mesmo mecânico já existir nesta OS e sem rateio especial,
    // consolida aumentando a quantidade em vez de duplicar a linha (evita duplicação por duplo clique)
    if (!executantes || !Array.isArray(executantes) || executantes.length === 0) {
      const [existingItems] = await pool.execute<any>(
        `SELECT id, quantity, unit_price, labor_price, total
         FROM os_order_items
         WHERE order_id = ?
           AND product_id = ?
           AND ((instalacao_id IS NULL AND ? IS NULL) OR instalacao_id = ?)
           AND ((mecanico_id IS NULL AND ? IS NULL) OR mecanico_id = ?)
         LIMIT 1`,
        [req.params.id, product.id as any, instId, instId, finalMecId, finalMecId]
      );
      const existingItem = (existingItems as any[])[0];
      if (existingItem) {
        const newQty = Number(existingItem.quantity) + qty;
        const newTotal = newQty * unitPrice;
        const newLp = Number(existingItem.labor_price || 0) + lp;
        let newComissaoValor = 0;
        if (comissaoPct && comissaoPct > 0) {
          const base = (product.type === 'service') ? (newTotal + newLp) : newTotal;
          newComissaoValor = (base * comissaoPct) / 100;
        }

        await pool.execute(
          `UPDATE os_order_items
           SET quantity = ?, unit_price = ?, labor_price = ?, total = ?, comissao_pct = ?, comissao_valor = ?
           WHERE id = ?`,
          [newQty, unitPrice, newLp, newTotal, comissaoPct, newComissaoValor, existingItem.id]
        );

        await recalcTotal(req.params.id);

        res.status(200).json({
          id: existingItem.id,
          code: product.code,
          description: product.description,
          type: product.type,
          quantity: newQty,
          unitPrice,
          laborPrice: newLp,
          total: newTotal,
          instalacaoId: instId,
          instalacaoSigla,
          mecanicoId: finalMecId,
          mecanicoNome: finalMecNome,
          comissaoPct,
          comissaoValor: newComissaoValor,
          executantes: [],
        });
        return;
      }
    }

    await pool.execute(
      `INSERT INTO os_order_items
         (id, order_id, product_id, code, description, type, quantity, unit_price, labor_price, total, instalacao_id, mecanico_id, mecanico_nome, comissao_pct, comissao_valor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemId, req.params.id, product.id as any, product.code as any, product.description as any, product.type as any, qty, unitPrice, lp, total, instId, finalMecId, finalMecNome, comissaoPct, comissaoValor],
    );

    let itemExecutantesSalvos: any[] = [];
    if (executantes && Array.isArray(executantes) && executantes.length > 0) {
      itemExecutantesSalvos = await saveItemExecutantes(req.params.id, itemId, String(product.type), total, lp, executantes);
      if (itemExecutantesSalvos.length > 0) {
        finalMecId = itemExecutantesSalvos[0].mecanicoId;
        finalMecNome = itemExecutantesSalvos[0].mecanicoNome;
        comissaoValor = itemExecutantesSalvos.reduce((acc, cur) => acc + (cur.comissaoValor || 0), 0);
      }
    }

    await recalcTotal(req.params.id);

    res.status(201).json({
      id: itemId,
      code: product.code,
      description: product.description,
      type: product.type,
      quantity: qty,
      unitPrice,
      laborPrice: lp,
      total,
      instalacaoId: instId,
      instalacaoSigla,
      mecanicoId: finalMecId,
      mecanicoNome: finalMecNome,
      comissaoPct,
      comissaoValor,
      executantes: itemExecutantesSalvos,
    });
  } catch (err) {
    console.error('POST /orders/:id/items error:', err);
    res.status(500).json({ message: 'Erro ao adicionar item' });
  }
});

// ── PATCH /orders/:id/items/:itemId ────────────────────────────────────────

router.patch('/:id/items/:itemId', async (req: Request, res: Response) => {
  const { quantity, unitPrice: reqUnitPrice, total: reqTotal, adminPassword, adminUserId, adminEmail } = req.body as {
    quantity?: number;
    unitPrice?: number;
    total?: number;
    adminPassword?: string;
    adminUserId?: number;
    adminEmail?: string;
  };

  if (quantity === undefined && reqUnitPrice === undefined && reqTotal === undefined) {
    res.status(400).json({ message: 'Informe quantity, unitPrice ou total para atualizar' });
    return;
  }

  if (quantity !== undefined && (isNaN(Number(quantity)) || Number(quantity) <= 0)) {
    res.status(400).json({ message: 'quantity deve ser maior que zero' });
    return;
  }

  if (reqUnitPrice !== undefined && (isNaN(Number(reqUnitPrice)) || Number(reqUnitPrice) < 0)) {
    res.status(400).json({ message: 'unitPrice não pode ser negativo' });
    return;
  }

  if (reqTotal !== undefined && (isNaN(Number(reqTotal)) || Number(reqTotal) < 0)) {
    res.status(400).json({ message: 'total não pode ser negativo' });
    return;
  }

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [rows] = await pool.execute(
      'SELECT * FROM os_order_items WHERE id = ? AND order_id = ?',
      [req.params.itemId, req.params.id],
    );
    const item = (rows as Record<string, unknown>[])[0];
    if (!item) { res.status(404).json({ message: 'Item não encontrado' }); return; }

    const oldQty = Number(item.quantity);
    const qty = quantity !== undefined ? Number(quantity) : oldQty;
    let unitPrice = Number(item.unit_price);
    let total = Number(item.total);
    let laborPrice = Number(item.labor_price || 0);

    if (quantity !== undefined && oldQty > 0 && qty !== oldQty && laborPrice > 0) {
      laborPrice = Number(((laborPrice / oldQty) * qty).toFixed(2));
    }

    if (reqTotal !== undefined) {
      total = Number(Number(reqTotal).toFixed(2));
      unitPrice = qty > 0 ? Number((total / qty).toFixed(4)) : unitPrice;
    } else if (reqUnitPrice !== undefined) {
      unitPrice = Number(Number(reqUnitPrice).toFixed(4));
      total = Number((qty * unitPrice).toFixed(2));
    } else if (quantity !== undefined) {
      total = Number((qty * unitPrice).toFixed(2));
    }

    // Bloqueia alteração livre do preço de peças (apenas Gerente/Admin ou com senha de Gerente/Admin)
    const oldUnitPrice = Number(item.unit_price);
    const isPart = String(item.type) !== 'service';
    const priceChanged = (reqUnitPrice !== undefined || reqTotal !== undefined) && Math.abs(unitPrice - oldUnitPrice) > 0.009;
    const userRole = String((req.user as JwtPayload)?.role || '').toLowerCase();
    const isManagerOrAdmin = ['owner', 'manager', 'admin'].includes(userRole);

    if (isPart && priceChanged && !isManagerOrAdmin) {
      const [[ordTenantRow]] = await pool.execute<any>(
        'SELECT tenant_id FROM os_orders WHERE id = ?',
        [req.params.id]
      );
      const authResult = await verifyAdminPassword({
        password: adminPassword,
        adminUserId,
        adminEmail,
        currentUserId: Number((req.user as JwtPayload)?.userId || 0),
        orderTenantId: Number(ordTenantRow?.tenant_id || 1),
      });
      if (!authResult.ok) {
        res.status(403).json({
          message: authResult.message || 'Apenas Gerente ou Administrador pode alterar o valor da peça. Informe a senha de autorização.',
        });
        return;
      }
    }

    let comissaoVal = item.comissao_valor !== null ? Number(item.comissao_valor) : null;
    if (item.comissao_pct !== null && item.comissao_pct !== undefined) {
      const isServ = item.type === 'service';
      const base = isServ ? (total + laborPrice) : total;
      comissaoVal = (base * Number(item.comissao_pct)) / 100;
    }

    await pool.execute(
      'UPDATE os_order_items SET quantity = ?, unit_price = ?, labor_price = ?, total = ?, comissao_valor = ? WHERE id = ?',
      [qty, unitPrice, laborPrice, total, comissaoVal, req.params.itemId],
    );

    await syncExecutantesValues(req.params.id, req.params.itemId, String(item.type), total, laborPrice);

    await recalcTotal(req.params.id);

    res.json({
      id: item.id,
      code: item.code,
      description: item.description,
      type: item.type,
      quantity: qty,
      unitPrice,
      laborPrice,
      total,
      mecanicoId: item.mecanico_id ? Number(item.mecanico_id) : null,
      mecanicoNome: item.mecanico_nome ?? null,
      comissaoPct: item.comissao_pct !== null ? Number(item.comissao_pct) : null,
      comissaoValor: comissaoVal,
    });
  } catch (err) {
    console.error('PATCH /orders/:id/items/:itemId error:', err);
    res.status(500).json({ message: 'Erro ao atualizar item' });
  }
});

// ── PATCH /orders/:id/mecanico ──────────────────────────────────────────────

router.patch('/:id/mecanico', async (req: Request, res: Response) => {
  const { mecanicoId, aplicarAosItens } = req.body as {
    mecanicoId: number | null;
    aplicarAosItens?: boolean;
  };

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    let mecNome: string | null = null;
    let mecServPct = 0;
    let mecPecaPct = 0;

    if (mecanicoId && Number(mecanicoId) > 0) {
      const [[mec]] = await pool.execute<any>(
        'SELECT nome, comissao_servico_pct, comissao_peca_pct FROM cad_mecanicos WHERE id = ?',
        [Number(mecanicoId)]
      );
      if (!mec) {
        res.status(404).json({ message: 'Mecânico não encontrado' });
        return;
      }
      mecNome = mec.nome;
      mecServPct = Number(mec.comissao_servico_pct || 0);
      mecPecaPct = Number(mec.comissao_peca_pct || 0);
    }

    await pool.execute(
      'UPDATE os_orders SET mecanico_id = ?, mecanico_nome = ?, updated_at = NOW() WHERE id = ?',
      [mecanicoId && Number(mecanicoId) > 0 ? Number(mecanicoId) : null, mecNome, req.params.id]
    );

    if (aplicarAosItens) {
      const [items] = await pool.execute<any>(
        'SELECT id, type, total, labor_price FROM os_order_items WHERE order_id = ?',
        [req.params.id]
      );
      for (const it of (items as any[])) {
        if (mecanicoId && Number(mecanicoId) > 0) {
          const isServ = it.type === 'service';
          const pct = isServ ? mecServPct : mecPecaPct;
          const base = isServ ? (Number(it.total) + Number(it.labor_price || 0)) : Number(it.total);
          const val = pct > 0 ? (base * pct) / 100 : 0;
          await pool.execute(
            'UPDATE os_order_items SET mecanico_id = ?, mecanico_nome = ?, comissao_pct = ?, comissao_valor = ? WHERE id = ?',
            [Number(mecanicoId), mecNome, pct, val, it.id]
          );
        } else {
          await pool.execute(
            'UPDATE os_order_items SET mecanico_id = NULL, mecanico_nome = NULL, comissao_pct = 0, comissao_valor = 0 WHERE id = ?',
            [it.id]
          );
        }
      }
    }

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PATCH /orders/:id/mecanico error:', err);
    res.status(500).json({ message: 'Erro ao atualizar mecânico da OS' });
  }
});

// ── PATCH /orders/:id/auxiliar ──────────────────────────────────────────────
router.patch('/:id/auxiliar', async (req: Request, res: Response) => {
  const { auxiliarId } = req.body as { auxiliarId?: number | null };
  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    let auxNome: string | null = null;
    if (auxiliarId && Number(auxiliarId) > 0) {
      const [[aux]] = await pool.execute<any>(
        'SELECT nome, apelido FROM cad_mecanicos WHERE id = ?',
        [Number(auxiliarId)]
      );
      if (!aux) {
        res.status(404).json({ message: 'Auxiliar de mecânico não encontrado' });
        return;
      }
      auxNome = aux.apelido || aux.nome;
    }

    await pool.execute(
      'UPDATE os_orders SET auxiliar_id = ?, auxiliar_nome = ?, updated_at = NOW() WHERE id = ?',
      [auxiliarId && Number(auxiliarId) > 0 ? Number(auxiliarId) : null, auxNome, req.params.id]
    );

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PATCH /orders/:id/auxiliar error:', err);
    res.status(500).json({ message: 'Erro ao atualizar auxiliar de mecânico da OS' });
  }
});

// ── PATCH /orders/:id/items/:itemId/mecanico ────────────────────────────────

router.patch('/:id/items/:itemId/mecanico', async (req: Request, res: Response) => {
  const { mecanicoId, comissaoPct: customPct } = req.body as {
    mecanicoId: number | null;
    comissaoPct?: number;
  };

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [rows] = await pool.execute<any>(
      'SELECT id, type, total, labor_price FROM os_order_items WHERE id = ? AND order_id = ?',
      [req.params.itemId, req.params.id]
    );
    const item = rows[0];
    if (!item) {
      res.status(404).json({ message: 'Item não encontrado' });
      return;
    }

    let mecNome: string | null = null;
    let comissaoPct: number | null = null;
    let comissaoValor: number | null = null;

    if (mecanicoId && Number(mecanicoId) > 0) {
      const [[mec]] = await pool.execute<any>(
        'SELECT nome, comissao_servico_pct, comissao_peca_pct FROM cad_mecanicos WHERE id = ?',
        [Number(mecanicoId)]
      );
      if (!mec) {
        res.status(404).json({ message: 'Mecânico não encontrado' });
        return;
      }
      mecNome = mec.nome;
      const isServ = item.type === 'service';
      comissaoPct = customPct !== undefined ? Number(customPct) : (isServ ? Number(mec.comissao_servico_pct || 0) : Number(mec.comissao_peca_pct || 0));
      const base = isServ ? (Number(item.total) + Number(item.labor_price || 0)) : Number(item.total);
      comissaoValor = comissaoPct > 0 ? (base * comissaoPct) / 100 : 0;
    }

    await pool.execute(
      'UPDATE os_order_items SET mecanico_id = ?, mecanico_nome = ?, comissao_pct = ?, comissao_valor = ? WHERE id = ?',
      [mecanicoId && Number(mecanicoId) > 0 ? Number(mecanicoId) : null, mecNome, comissaoPct, comissaoValor, req.params.itemId]
    );

    // Se o usuário selecionou um mecânico direto no item, limpa rateio de múltiplos executantes
    await pool.execute('DELETE FROM os_item_executantes WHERE item_id = ?', [req.params.itemId]).catch(() => {});

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PATCH /orders/:id/items/:itemId/mecanico error:', err);
    res.status(500).json({ message: 'Erro ao atribuir mecânico ao item' });
  }
});

// ── PUT /orders/:id/items/:itemId/rateio ────────────────────────────────────
// Configura rateio de mão de obra entre múltiplos executantes (mecânico titular + auxiliar ou equipe)
router.put('/:id/items/:itemId/rateio', async (req: Request, res: Response) => {
  const { executantes } = req.body as { executantes?: ExecutanteInput[] };

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [rows] = await pool.execute<any>(
      'SELECT id, type, total, labor_price FROM os_order_items WHERE id = ? AND order_id = ?',
      [req.params.itemId, req.params.id]
    );
    const item = rows[0];
    if (!item) {
      res.status(404).json({ message: 'Item não encontrado' });
      return;
    }

    if (executantes && Array.isArray(executantes) && executantes.length > 0) {
      await saveItemExecutantes(
        req.params.id,
        req.params.itemId,
        String(item.type),
        Number(item.total),
        Number(item.labor_price || 0),
        executantes
      );
    } else {
      await pool.execute('DELETE FROM os_item_executantes WHERE item_id = ?', [req.params.itemId]).catch(() => {});
      const [[itemData]] = await pool.query<any>(
        'SELECT mecanico_id, type, total, labor_price FROM os_order_items WHERE id = ?',
        [req.params.itemId]
      );
      if (itemData?.mecanico_id) {
        const [[mec]] = await pool.query<any>(
          'SELECT comissao_servico_pct, comissao_peca_pct FROM cad_mecanicos WHERE id = ?',
          [itemData.mecanico_id]
        );
        const isServico = itemData.type === 'service';
        const pct = mec ? Number(isServico ? mec.comissao_servico_pct : mec.comissao_peca_pct || 0) : 0;
        const base = isServico ? (Number(itemData.total) + Number(itemData.labor_price || 0)) : Number(itemData.labor_price || 0);
        const comissao = pct > 0 ? (base * pct) / 100 : 0;
        await pool.execute('UPDATE os_order_items SET comissao_valor = ? WHERE id = ?', [comissao, req.params.itemId]);
      } else {
        await pool.execute('UPDATE os_order_items SET comissao_valor = 0 WHERE id = ?', [req.params.itemId]);
      }
    }

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PUT /orders/:id/items/:itemId/rateio error:', err);
    res.status(500).json({ message: 'Erro ao salvar rateio do item' });
  }
});

// ── PATCH /orders/:id/status ────────────────────────────────────────────────

router.patch('/:id/status', async (req: Request, res: Response) => {
  const { status } = req.body as { status?: string };
  const allowed = ['quote', 'open', 'in_progress', 'closed'];

  if (!status || !allowed.includes(status)) {
    res.status(400).json({ message: `Status deve ser: ${allowed.join(', ')}` });
    return;
  }

  try {
    // Verificar acesso ao tenant
    const [rows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (rows as Record<string, any>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }
    const allowedT = allowedTenants(req.user!);
    if (allowedT !== null && !allowedT.includes(order.tenant_id)) {
      res.status(403).json({ message: 'Sem acesso a esta OS' });
      return;
    }

    if (order.venda_controle) {
      res.status(422).json({
        message: `Esta OS já foi finalizada no PDV (Venda #${order.venda_controle}) e não pode ter seu status alterado, ser reaberta ou zerada.`
      });
      return;
    }

    // Regra obrigatória: Se estiver aprovando/ativando um orçamento (quote -> open/in_progress), CEP e Endereço devem existir
    const [[currentOrder]] = await pool.query<any>('SELECT status, client_cep, client_address FROM os_orders WHERE id = ?', [req.params.id]);
    if (currentOrder?.status === 'quote' && (status === 'open' || status === 'in_progress')) {
      const cep = String(currentOrder.client_cep ?? '').trim();
      const endereco = String(currentOrder.client_address ?? '').trim();

      if (!cep || cep.replace(/\D/g, '').length < 8) {
        res.status(422).json({
          message: 'Para aprovar o orçamento, é obrigatório preencher um CEP válido do cliente.'
        });
        return;
      }
      if (!endereco || endereco.length < 3) {
        res.status(422).json({
          message: 'Para aprovar o orçamento, é obrigatório preencher o endereço do cliente.'
        });
        return;
      }
    }

    if (status === 'closed') {
      const { adminPassword, adminUserId, adminEmail, supervisorPin, isBalcao, client } = req.body as {
        adminPassword?: string;
        adminUserId?: number;
        adminEmail?: string;
        supervisorPin?: string;
        isBalcao?: boolean;
        client?: {
          name?: string;
          document?: string;
          phone?: string;
          cep?: string;
          address?: string;
          endereco?: string;
        };
      };

      const mecNome = String(order.mecanico_nome ?? '').toUpperCase();
      const placa = String(order.plate ?? '').toUpperCase();
      const isBalcaoOrder = isBalcao === true ||
        mecNome.includes('BALC') ||
        placa.includes('BALC') ||
        (Number(order.labor_amount ?? 0) === 0 && (!order.mecanico_id || mecNome.includes('BALC')));

      let adminUser: { id: number; nome: string; role?: string } | null = null;

      // 1. Validação por PIN de Supervisor (4 dígitos)
      if (supervisorPin && /^\d{4}$/.test(String(supervisorPin).trim())) {
        const pin = String(supervisorPin).trim();
        const [pinRows] = await pool.query<any>(
          'SELECT id, supervisor_name FROM os_supervisor_pins WHERE pin = ? AND active = 1',
          [pin]
        );
        const pinRec = pinRows[0];
        if (pinRec) {
          adminUser = {
            id: pinRec.id || req.user!.userId,
            nome: pinRec.supervisor_name || 'Supervisor',
            role: 'manager',
          };
        } else if (process.env.SUPERVISOR_PIN && pin === process.env.SUPERVISOR_PIN) {
          adminUser = {
            id: req.user!.userId,
            nome: 'Supervisor',
            role: 'manager',
          };
        } else if (!isBalcaoOrder) {
          res.status(401).json({ message: 'PIN de supervisor incorreto. Encerramento de OS não autorizado.' });
          return;
        }
      }

      // 2. Validação por Senha de Administrador (se fornecida ou se for OS de oficina sem PIN)
      if (!adminUser && (adminPassword || !isBalcaoOrder)) {
        const authResult = await verifyAdminPassword({
          password: adminPassword,
          adminUserId,
          adminEmail,
          currentUserId: req.user!.userId,
          orderTenantId: Number(order.tenant_id),
        });

        if (!authResult.ok) {
          if (!isBalcaoOrder) {
            const code = authResult.message?.includes('obrigatória') ? 400
              : authResult.message?.includes('incorreta') ? 401
              : 403;
            res.status(code).json({ message: authResult.message });
            return;
          }
        } else {
          adminUser = authResult.adminUser;
        }
      }

      // 3. Fallback para Venda de Balcão (permite liberação direta ao caixa pelo operador logado)
      if (!adminUser && isBalcaoOrder) {
        adminUser = {
          id: req.user!.userId,
          nome: (req.user as any)?.nome || req.user?.email || 'Operador Balcão',
          role: req.user!.role,
        };
      }

      if (!adminUser) {
        res.status(400).json({ message: 'Autorização necessária para finalizar a Ordem de Serviço.' });
        return;
      }

      // Validação dos dados do cliente para envio ao PDV
      let finalClientName = client?.name !== undefined ? String(client.name).trim() : (order.client_name ? String(order.client_name).trim() : '');
      const finalClientDoc = client?.document !== undefined ? String(client.document).trim() : (order.client_document ? String(order.client_document).trim() : '');
      const finalClientPhone = client?.phone !== undefined ? String(client.phone).trim() : (order.client_phone ? String(order.client_phone).trim() : '');
      const finalClientCep = client?.cep !== undefined ? String(client.cep).trim() : (order.client_cep ? String(order.client_cep).trim() : '');
      const finalClientAddress = client?.address !== undefined
        ? String(client.address).trim()
        : (client?.endereco !== undefined ? String(client.endereco).trim() : (order.client_address ? String(order.client_address).trim() : ''));

      if (isBalcaoOrder) {
        if (!finalClientName) {
          finalClientName = 'Consumidor Balcão';
        }
        // No balcão rápido, CPF, Telefone, CEP e Endereço são opcionais
      } else {
        if (!finalClientName) {
          finalClientName = order.plate ? `Cliente (${order.plate})` : 'Cliente Oficina';
        }

        // Validação estrita preservada para fechamento administrativo via Web (sem supervisorPin no tablet)
        if (!supervisorPin) {
          const cleanDoc = finalClientDoc.replace(/\D/g, '');
          if (!cleanDoc || (cleanDoc.length !== 11 && cleanDoc.length !== 14)) {
            res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher um CPF (11 dígitos) ou CNPJ (14 dígitos) válido do cliente.' });
            return;
          }

          const cleanPhone = finalClientPhone.replace(/\D/g, '');
          if (!cleanPhone || cleanPhone.length < 8) {
            res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório informar um telefone / WhatsApp válido do cliente.' });
            return;
          }

          const cleanCep = finalClientCep.replace(/\D/g, '');
          if (!cleanCep || cleanCep.length !== 8) {
            res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher um CEP válido (8 dígitos) do cliente.' });
            return;
          }

          if (!finalClientAddress || finalClientAddress.length < 3) {
            res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher o endereço completo do cliente.' });
            return;
          }
        }
      }

      await pool.execute(
        `UPDATE os_orders
         SET status = 'closed',
             updated_at = NOW(),
             closed_at = NOW(),
             client_name = ?,
             client_document = ?,
             client_phone = ?,
             client_cep = ?,
             client_address = ?,
             finalizado_por_id = ?,
             finalizado_por_nome = ?
         WHERE id = ?`,
        [
          finalClientName,
          finalClientDoc || null,
          finalClientPhone || null,
          finalClientCep || null,
          finalClientAddress || null,
          adminUser.id,
          adminUser.nome,
          req.params.id,
        ],
      );

      // Sincroniza dados confirmados em cad_clientes
      const clientId = order.client_id ? Number(order.client_id) : null;
      if (clientId) {
        await syncCadCliente({
          clientId,
          name: finalClientName,
          phone: finalClientPhone,
          document: finalClientDoc,
          cep: finalClientCep,
          address: finalClientAddress,
          plate: String(order.plate || ''),
          model: String(order.model || ''),
        }).catch((e) => console.error('Erro ao atualizar cad_clientes no finalizar status:', e));
      }
    } else {
      await pool.execute(
        'UPDATE os_orders SET status = ?, updated_at = NOW(), closed_at = NULL WHERE id = ?',
        [status, req.params.id],
      );
    }

    const [updRows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const updated = (updRows as Record<string, unknown>[])[0];
    if (!updated) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    const items = await fetchItems(req.params.id);

    res.json(formatOrder(updated, items));
  } catch (err) {
    console.error('PATCH /orders/:id/status error:', err);
    res.status(500).json({ message: 'Erro ao atualizar status da OS' });
  }
});

// ── POST /orders/:id/finalizar ──────────────────────────────────────────────
// Finaliza a Ordem de Serviço com validação de senha de administrador ou PIN de supervisor e confirmação dos dados
router.post('/:id/finalizar', async (req: Request, res: Response) => {
  const { adminPassword, adminUserId, adminEmail, supervisorPin, isBalcao, client } = req.body as {
    adminPassword?: string;
    adminUserId?: number;
    adminEmail?: string;
    supervisorPin?: string;
    isBalcao?: boolean;
    client?: {
      name?: string;
      document?: string;
      phone?: string;
      cep?: string;
      address?: string;
      endereco?: string;
    };
  };

  try {
    const [rows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (rows as Record<string, unknown>[])[0];
    if (!order) {
      res.status(404).json({ message: 'OS não encontrada' });
      return;
    }

    const allowedT = allowedTenants(req.user!);
    if (allowedT !== null && !allowedT.includes(Number(order.tenant_id))) {
      res.status(403).json({ message: 'Sem acesso a esta OS' });
      return;
    }

    if (order.venda_controle) {
      res.status(422).json({
        message: `Esta OS já foi finalizada no PDV (Venda #${order.venda_controle}) e não pode ter seu status alterado.`
      });
      return;
    }

    if (order.status === 'closed') {
      res.status(400).json({ message: 'Esta Ordem de Serviço já está finalizada.' });
      return;
    }

    const mecNome = String(order.mecanico_nome ?? '').toUpperCase();
    const placa = String(order.plate ?? '').toUpperCase();
    const isBalcaoOrder = isBalcao === true ||
      mecNome.includes('BALC') ||
      placa.includes('BALC') ||
      (Number(order.labor_amount ?? 0) === 0 && (!order.mecanico_id || mecNome.includes('BALC')));

    let adminUser: { id: number; nome: string; role?: string } | null = null;

    // 1. Validação por PIN de Supervisor (4 dígitos)
    if (supervisorPin && /^\d{4}$/.test(String(supervisorPin).trim())) {
      const pin = String(supervisorPin).trim();
      const [pinRows] = await pool.query<any>(
        'SELECT id, supervisor_name FROM os_supervisor_pins WHERE pin = ? AND active = 1',
        [pin]
      );
      const pinRec = pinRows[0];
      if (pinRec) {
        adminUser = {
          id: pinRec.id || req.user!.userId,
          nome: pinRec.supervisor_name || 'Supervisor',
          role: 'manager',
        };
      } else if (process.env.SUPERVISOR_PIN && pin === process.env.SUPERVISOR_PIN) {
        adminUser = {
          id: req.user!.userId,
          nome: 'Supervisor',
          role: 'manager',
        };
      } else if (!isBalcaoOrder) {
        res.status(401).json({ message: 'PIN de supervisor incorreto. Encerramento de OS não autorizado.' });
        return;
      }
    }

    // 2. Validação por Senha de Administrador (se fornecida ou se for OS de oficina sem PIN)
    if (!adminUser && (adminPassword || !isBalcaoOrder)) {
      const authResult = await verifyAdminPassword({
        password: adminPassword,
        adminUserId,
        adminEmail,
        currentUserId: req.user!.userId,
        orderTenantId: Number(order.tenant_id),
      });

      if (!authResult.ok) {
        if (!isBalcaoOrder) {
          const code = authResult.message?.includes('obrigatória') ? 400
            : authResult.message?.includes('incorreta') ? 401
            : 403;
          res.status(code).json({ message: authResult.message });
          return;
        }
      } else {
        adminUser = authResult.adminUser;
      }
    }

    // 3. Fallback para Venda de Balcão (permite liberação direta ao caixa pelo operador logado)
    if (!adminUser && isBalcaoOrder) {
      adminUser = {
        id: req.user!.userId,
        nome: (req.user as any)?.nome || req.user?.email || 'Operador Balcão',
        role: req.user!.role,
      };
    }

    if (!adminUser) {
      res.status(400).json({ message: 'Autorização necessária para finalizar a Ordem de Serviço.' });
      return;
    }

    // Validação dos dados do cliente para envio ao PDV
    let finalClientName = client?.name !== undefined ? String(client.name).trim() : (order.client_name ? String(order.client_name).trim() : '');
    const finalClientDoc = client?.document !== undefined ? String(client.document).trim() : (order.client_document ? String(order.client_document).trim() : '');
    const finalClientPhone = client?.phone !== undefined ? String(client.phone).trim() : (order.client_phone ? String(order.client_phone).trim() : '');
    const finalClientCep = client?.cep !== undefined ? String(client.cep).trim() : (order.client_cep ? String(order.client_cep).trim() : '');
    const finalClientAddress = client?.address !== undefined
      ? String(client.address).trim()
      : (client?.endereco !== undefined ? String(client.endereco).trim() : (order.client_address ? String(order.client_address).trim() : ''));

    if (isBalcaoOrder) {
      if (!finalClientName) {
        finalClientName = 'Consumidor Balcão';
      }
    } else {
      if (!finalClientName) {
        finalClientName = order.plate ? `Cliente (${order.plate})` : 'Cliente Oficina';
      }

      // Validação estrita mantida caso seja encerramento administrativo via Web (sem supervisorPin no tablet)
      if (!supervisorPin) {
        const cleanDoc = finalClientDoc.replace(/\D/g, '');
        if (!cleanDoc || (cleanDoc.length !== 11 && cleanDoc.length !== 14)) {
          res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher um CPF (11 dígitos) ou CNPJ (14 dígitos) válido do cliente.' });
          return;
        }

        const cleanPhone = finalClientPhone.replace(/\D/g, '');
        if (!cleanPhone || cleanPhone.length < 8) {
          res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório informar um telefone / WhatsApp válido do cliente.' });
          return;
        }

        const cleanCep = finalClientCep.replace(/\D/g, '');
        if (!cleanCep || cleanCep.length !== 8) {
          res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher um CEP válido (8 dígitos) do cliente.' });
          return;
        }

        if (!finalClientAddress || finalClientAddress.length < 3) {
          res.status(422).json({ message: 'Para finalizar a OS e enviar ao PDV, é obrigatório preencher o endereço completo do cliente.' });
          return;
        }
      }
    }

    await pool.execute(
      `UPDATE os_orders
       SET status = 'closed',
           closed_at = NOW(),
           client_name = ?,
           client_document = ?,
           client_phone = ?,
           client_cep = ?,
           client_address = ?,
           finalizado_por_id = ?,
           finalizado_por_nome = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        finalClientName,
        finalClientDoc || null,
        finalClientPhone || null,
        finalClientCep || null,
        finalClientAddress || null,
        adminUser.id,
        adminUser.nome,
        req.params.id,
      ]
    );

    // Sincroniza dados confirmados em cad_clientes
    const clientId = order.client_id ? Number(order.client_id) : null;
    if (clientId) {
      await syncCadCliente({
        clientId,
        name: finalClientName,
        phone: finalClientPhone,
        document: finalClientDoc,
        cep: finalClientCep,
        address: finalClientAddress,
        plate: String(order.plate || ''),
        model: String(order.model || ''),
      }).catch((e) => console.error('Erro ao atualizar cad_clientes no finalizar:', e));
    }

    const [updRows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const updated = (updRows as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id);

    res.json(formatOrder(updated, items));
  } catch (err) {
    console.error('POST /orders/:id/finalizar error:', err);
    res.status(500).json({ message: 'Erro ao finalizar Ordem de Serviço' });
  }
});

// ── POST /orders/:id/approve ────────────────────────────────────────────────
// Aprova um orçamento transformando-o em OS aberta (status = 'open')
router.post('/:id/approve', async (req: Request, res: Response) => {
  try {
    const [rows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (rows as Record<string, unknown>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    const allowedT = allowedTenants(req.user!);
    if (allowedT !== null && !allowedT.includes(Number(order.tenant_id))) {
      res.status(403).json({ message: 'Sem acesso a esta OS' });
      return;
    }

    if (order.venda_controle) {
      res.status(422).json({
        message: `Esta OS já foi finalizada no PDV (Venda #${order.venda_controle}) e não pode ser alterada.`
      });
      return;
    }

    // Regra obrigatória: CEP e Endereço devem existir no orçamento antes da aprovação
    const cep = String(order.client_cep ?? '').trim();
    const endereco = String(order.client_address ?? '').trim();

    if (!cep || cep.replace(/\D/g, '').length < 8) {
      res.status(422).json({
        message: 'Para aprovar o orçamento, é obrigatório preencher um CEP válido do cliente.'
      });
      return;
    }

    if (!endereco || endereco.length < 3) {
      res.status(422).json({
        message: 'Para aprovar o orçamento, é obrigatório preencher o endereço completo do cliente.'
      });
      return;
    }

    await pool.execute(
      "UPDATE os_orders SET status = 'open', updated_at = NOW() WHERE id = ?",
      [req.params.id],
    );

    const [updRows] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const updated = (updRows as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id);

    res.json(formatOrder(updated, items));
  } catch (err) {
    console.error('POST /orders/:id/approve error:', err);
    res.status(500).json({ message: 'Erro ao aprovar orçamento' });
  }
});

// ── PATCH /orders/:id/labor ─────────────────────────────────────────────────

router.patch('/:id/labor', async (req: Request, res: Response) => {
  const { amount } = req.body as { amount?: number };

  if (amount === undefined || Number(amount) < 0) {
    res.status(400).json({ message: 'amount deve ser >= 0' });
    return;
  }

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    await pool.execute(
      'UPDATE os_orders SET labor_amount = ?, updated_at = NOW() WHERE id = ?',
      [Number(amount), req.params.id],
    );

    await recalcTotal(req.params.id);

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PATCH /orders/:id/labor error:', err);
    res.status(500).json({ message: 'Erro ao atualizar mão de obra' });
  }
});

// ── PATCH /orders/:id/items/:itemId/labor ──────────────────────────────────

router.patch('/:id/items/:itemId/labor', async (req: Request, res: Response) => {
  const { laborPrice } = req.body as { laborPrice?: number };

  if (laborPrice === undefined || Number(laborPrice) < 0) {
    res.status(400).json({ message: 'laborPrice deve ser >= 0' });
    return;
  }

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [rows] = await pool.execute<any>(
      'SELECT id, type, total, comissao_pct FROM os_order_items WHERE id = ? AND order_id = ?',
      [req.params.itemId, req.params.id]
    );
    const item = rows[0];
    const lp = Number(laborPrice);
    let comissaoVal = 0;
    if (item && item.comissao_pct !== null && item.comissao_pct !== undefined) {
      const isServ = item.type === 'service';
      const base = isServ ? (Number(item.total) + lp) : Number(item.total);
      comissaoVal = (base * Number(item.comissao_pct)) / 100;
    }

    await pool.execute(
      'UPDATE os_order_items SET labor_price = ?, comissao_valor = ? WHERE id = ? AND order_id = ?',
      [lp, comissaoVal, req.params.itemId, req.params.id],
    );

    await syncExecutantesValues(req.params.id, req.params.itemId, String(item.type), Number(item.total), lp);

    await recalcTotal(req.params.id);

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    const items = await fetchItems(req.params.id, Number(order.tenant_id));

    res.json(formatOrder(order, items));
  } catch (err) {
    console.error('PATCH /orders/:id/items/:itemId/labor error:', err);
    res.status(500).json({ message: 'Erro ao atualizar mão de obra do item' });
  }
});

// ── DELETE /orders/:id/items/:itemId ───────────────────────────────────────

router.delete('/:id/items/:itemId', async (req: Request, res: Response) => {
  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    await pool.execute('DELETE FROM os_item_executantes WHERE item_id = ?', [req.params.itemId]).catch(() => {});

    await pool.execute(
      'DELETE FROM os_order_items WHERE id = ? AND order_id = ?',
      [req.params.itemId, req.params.id],
    );

    await recalcTotal(req.params.id);

    res.status(204).send();
  } catch (err) {
    console.error('DELETE /orders/:id/items/:itemId error:', err);
    res.status(500).json({ message: 'Erro ao remover item' });
  }
});

// ── PATCH /orders/:id/client ───────────────────────────────────────────────

router.patch('/:id/client', async (req: Request, res: Response) => {
  const { name, phone, document, cep, address, endereco } = req.body as {
    name?: string;
    phone?: string;
    document?: string;
    cep?: string;
    address?: string;
    endereco?: string;
  };

  const clientName = String(name || '').trim();
  const clientPhone = String(phone || '').trim();
  const clientDoc = document ? String(document).trim() : null;
  const clientCep = cep ? String(cep).trim() : null;
  const clientAddress = address ? String(address).trim() : (endereco ? String(endereco).trim() : null);

  if (!clientName) {
    res.status(400).json({ message: 'Nome do cliente é obrigatório' });
    return;
  }
  if (!clientPhone || clientPhone.replace(/\D/g, '').length < 8) {
    res.status(400).json({ message: 'Número de telefone / WhatsApp do cliente é obrigatório' });
    return;
  }

  try {
    if (!await assertOrderOpen(req.params.id, req.user!, req, res)) return;

    const [orders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const order = (orders as Record<string, unknown>[])[0];
    if (!order) { res.status(404).json({ message: 'OS não encontrada' }); return; }

    const clientId = order.client_id ? Number(order.client_id) : null;
    if (clientId) {
      await syncCadCliente({
        clientId,
        name: clientName,
        phone: clientPhone,
        document: clientDoc,
        cep: clientCep,
        address: clientAddress,
        plate: String(order.plate || ''),
        model: String(order.model || ''),
      }).catch((e) => console.error('Erro ao atualizar cad_clientes:', e));
    }

    await pool.execute(
      `UPDATE os_orders
       SET client_name = ?, client_phone = ?, client_document = ?, client_cep = ?, client_address = ?, updated_at = NOW()
       WHERE id = ?`,
      [clientName, clientPhone, clientDoc, clientCep, clientAddress, req.params.id]
    );

    const [updatedOrders] = await pool.execute('SELECT * FROM os_orders WHERE id = ?', [req.params.id]);
    const updatedOrder = (updatedOrders as Record<string, unknown>[])[0];
    const items = await fetchItems(req.params.id);

    res.json(formatOrder(updatedOrder, items));
  } catch (err) {
    console.error('PATCH /orders/:id/client error:', err);
    res.status(500).json({ message: 'Erro ao atualizar dados do cliente' });
  }
});

router.delete('/:id', async (req: Request, res: Response) => {
  const user = req.user as JwtPayload;
  if (!['owner', 'manager'].includes(String(user?.role || '').toLowerCase())) {
    res.status(403).json({ message: 'Apenas Proprietário ou Gerente têm permissão para excluir Ordens de Serviço e Orçamentos.' });
    return;
  }

  const osId = String(req.params.id);
  const conn = await pool.getConnection();
  try {
    const { clause: tenantClause, params: tenantParams } = tenantWhereClause(user, req, false, 'tenant_id');
    const whereStr = tenantClause ? ` WHERE id = ? AND ${tenantClause.replace(/^\s*WHERE\s*/i, '')}` : ' WHERE id = ?';
    const [[order]] = await pool.query<any>(
      `SELECT id, plate, model, venda_controle, tenant_id FROM os_orders${whereStr}`,
      [osId, ...tenantParams]
    );

    if (!order) {
      res.status(404).json({ message: 'Ordem de serviço não encontrada.' });
      return;
    }

    if (order.venda_controle) {
      res.status(422).json({
        message: `Não é possível excluir a Ordem de Serviço ${order.plate} pois ela já foi finalizada no caixa na Venda #${order.venda_controle}. Para estorná-la, cancele a venda correspondente no Caixa.`
      });
      return;
    }

    await conn.beginTransaction();

    await conn.query('DELETE FROM os_item_executantes WHERE order_id = ?', [osId]).catch(() => {});
    await conn.query(
      'DELETE FROM os_item_executantes WHERE item_id IN (SELECT id FROM os_order_items WHERE order_id = ?)',
      [osId]
    ).catch(() => {});

    await conn.query('DELETE FROM os_order_items WHERE order_id = ?', [osId]);
    await conn.query('DELETE FROM os_orders WHERE id = ?', [osId]);

    await conn.commit();

    res.json({
      success: true,
      message: `Ordem de Serviço ${order.plate} (${order.model}) excluída com sucesso.`
    });
  } catch (err: any) {
    await conn.rollback();
    console.error('DELETE /orders/:id error:', err);
    res.status(500).json({ message: err?.message || 'Erro ao excluir ordem de serviço' });
  } finally {
    conn.release();
  }
});

export default router;
