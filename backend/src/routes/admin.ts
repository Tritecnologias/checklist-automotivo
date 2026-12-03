import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db';
import { JWT_SECRET, type JwtPayload } from '../middleware/auth';
import { getUserPermissions, userHasPermission } from '../lib/permissions';

const router = Router();
async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  // Autenticação estrita via JWT com verificação de papéis e permissões
  const authHeader = req.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ message: 'Não autorizado: Token JWT obrigatório' });
    return;
  }

  try {
    const payload = jwt.verify(authHeader.slice(7), JWT_SECRET) as JwtPayload;
    req.user = payload;

    if (payload.role === 'owner' || payload.role === 'manager') {
      next();
      return;
    }

    // Verifica se o usuário (ex: caixa ou operador) tem permissão para a funcionalidade
    const perms = await getUserPermissions(payload.userId, payload.role);
    const path = req.path;
    let needed = 'produtos';
    if (path.includes('clients')) {
      needed = 'clientes';
    } else if (path.includes('product-types')) {
      // Leitura de tipos para seleção em produtos é liberada com 'produtos' ou 'config_tipos'
      if (req.method === 'GET' && userHasPermission(perms, 'produtos', payload.role)) {
        needed = 'produtos';
      } else {
        needed = 'config_tipos';
      }
    } else if (path.includes('instalacoes')) {
      // Leitura de instalações ou vínculo ao produto é liberada com 'produtos' ou 'config_instalacoes'
      if ((req.method === 'GET' || path.includes('/products/')) && userHasPermission(perms, 'produtos', payload.role)) {
        needed = 'produtos';
      } else {
        needed = 'config_instalacoes';
      }
    }

    if (userHasPermission(perms, needed, payload.role)) {
      next();
      return;
    } else {
      res.status(403).json({ message: 'Permissão insuficiente para este recurso' });
      return;
    }
  } catch {
    res.status(401).json({ message: 'Token inválido ou expirado' });
  }
}


router.use(requireAdmin);

function getAdminTenantId(req: Request): number {
  const user = req.user as JwtPayload | undefined;
  const h = Number(req.headers['x-tenant-id']);
  if (h > 0) {
    if (!user || user.role === 'owner' || user.tenantIds?.includes(h)) {
      return h;
    }
  }
  return user?.tenantIds?.[0] ?? 1;
}

// ── PRODUTOS ────────────────────────────────────────────────────────────────

router.get('/products', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const search = String(req.query.search ?? '').trim();
  const page   = Math.max(1, Number(req.query.page ?? 1));
  const limit  = 50;
  const offset = (page - 1) * limit;
  const status = String(req.query.status ?? 'ativos'); // 'ativos' | 'inativos' | 'todos'
  const tipoFilter = req.query.tipo ? Number(req.query.tipo) : null;

  const whereParts: string[] = ['COALESCE(pst.excluido, 0) = 0'];
  const params: any[] = [];

  if (status === 'ativos') {
    whereParts.push('COALESCE(pst.inativo, p.inativo) = 0');
  } else if (status === 'inativos') {
    whereParts.push('COALESCE(pst.inativo, p.inativo) = 1');
  }

  if (tipoFilter) {
    whereParts.push('p.id_tipo = ?');
    params.push(tipoFilter);
  }

  if (search.length >= 2) {
    whereParts.push('(p.nome_produto LIKE ? OR p.cod_barra LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  const where = 'WHERE ' + whereParts.join(' AND ');

  const [[{ total }]] = await pool.query<any>(
    `SELECT COUNT(*) as total
     FROM cad_produtos p
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     ${where}`,
    [tenantId, ...params]
  );

  const [[counts]] = await pool.query<any>(
    `SELECT
       COUNT(*) as total,
       COUNT(CASE WHEN COALESCE(pst.inativo, p.inativo) = 0 THEN 1 END) as total_ativos,
       COUNT(CASE WHEN COALESCE(pst.inativo, p.inativo) = 1 THEN 1 END) as total_inativos
     FROM cad_produtos p
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     WHERE COALESCE(pst.excluido, 0) = 0`,
    [tenantId]
  );

  const saldoExpr = `COALESCE(pst.saldo, IF(? = 1, p.estoque, 0))`;

  const [rows] = await pool.query<any>(
    `SELECT p.id, p.nome_produto, p.cod_barra, p.unidade, p.id_tipo,
            t.nome_tipo AS tipo_nome,
            COALESCE(t.is_service, 0) AS is_service,
            p.vr_compra, p.vr_venda, p.vr_venda_2,
            ${saldoExpr} AS estoque,
            COALESCE(p.controla_estoque, 1) AS controla_estoque,
            COALESCE(pst.inativo, p.inativo) AS inativo
     FROM cad_produtos p
     LEFT JOIN cad_produtos_tipo t ON t.id = p.id_tipo
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     ${where}
     ORDER BY p.nome_produto LIMIT ? OFFSET ?`,
    [tenantId, tenantId, ...params, limit, offset]
  );

  res.json({
    data: rows.map((r: any) => ({
      ...r,
      tipo_nome: r.tipo_nome ?? null,
      is_service: Number(r.is_service ?? 0),
      estoque: Number(r.estoque ?? 0),
      controla_estoque: Number(r.controla_estoque ?? 1),
      vr_compra: Number(r.vr_compra ?? 0),
      vr_venda: Number(r.vr_venda ?? 0),
      vr_venda_2: Number(r.vr_venda_2 ?? 0),
    })),
    total,
    page,
    pages: Math.ceil(total / limit),
    counts: {
      total: Number(counts.total ?? 0),
      total_ativos: Number(counts.total_ativos ?? 0),
      total_inativos: Number(counts.total_inativos ?? 0),
    },
  });
});

function normalizeProductText(val: unknown): string {
  return String(val ?? '').replace(/\s+/g, ' ').trim();
}

async function validateProductUniqueness(params: {
  nome_produto?: string;
  cod_barra?: string;
  excludeId?: number;
  confirmar_nome_duplicado?: boolean;
}): Promise<{ status: number; code: string; message: string } | null> {
  const nome = normalizeProductText(params.nome_produto);
  const cod = normalizeProductText(params.cod_barra);

  if (!nome) {
    return { status: 400, code: 'NAME_REQUIRED', message: 'O nome do produto é obrigatório.' };
  }

  if (cod) {
    const sqlCod = params.excludeId
      ? `SELECT id, nome_produto FROM cad_produtos
         WHERE TRIM(cod_barra) != '' AND LOWER(TRIM(cod_barra)) = LOWER(?) AND id <> ?
         LIMIT 1`
      : `SELECT id, nome_produto FROM cad_produtos
         WHERE TRIM(cod_barra) != '' AND LOWER(TRIM(cod_barra)) = LOWER(?)
         LIMIT 1`;
    const codParams = params.excludeId ? [cod, params.excludeId] : [cod];
    const [[dupCod]] = await pool.query<any>(sqlCod, codParams);
    if (dupCod) {
      return {
        status: 409,
        code: 'DUPLICATE_CODE',
        message: `Já existe um produto cadastrado com este código ("${dupCod.nome_produto}").`,
      };
    }
  }

  if (!params.confirmar_nome_duplicado) {
    const sqlNome = params.excludeId
      ? `SELECT id, nome_produto, cod_barra FROM cad_produtos
         WHERE REGEXP_REPLACE(LOWER(TRIM(nome_produto)), '[[:space:]]+', ' ') = LOWER(?) AND id <> ?
         LIMIT 1`
      : `SELECT id, nome_produto, cod_barra FROM cad_produtos
         WHERE REGEXP_REPLACE(LOWER(TRIM(nome_produto)), '[[:space:]]+', ' ') = LOWER(?)
         LIMIT 1`;
    const nomeParams = params.excludeId ? [nome, params.excludeId] : [nome];
    const [[dupNome]] = await pool.query<any>(sqlNome, nomeParams);
    if (dupNome) {
      const codInfo = dupNome.cod_barra ? ` - Cód: ${dupNome.cod_barra}` : '';
      return {
        status: 409,
        code: 'DUPLICATE_NAME',
        message: `Já existe um produto cadastrado com este nome ("${dupNome.nome_produto}"${codInfo}). Deseja continuar mesmo assim?`,
      };
    }
  }

  return null;
}

router.put('/products/:id', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const prodId = Number(req.params.id);
  const {
    nome_produto, cod_barra, unidade, id_tipo,
    vr_compra, vr_venda, vr_venda_2, estoque,
    controla_estoque, confirmar_nome_duplicado,
  } = req.body;

  const nomeNorm = normalizeProductText(nome_produto);
  const codNorm = normalizeProductText(cod_barra);

  const dupErr = await validateProductUniqueness({
    nome_produto: nomeNorm,
    cod_barra: codNorm,
    excludeId: prodId,
    confirmar_nome_duplicado: Boolean(confirmar_nome_duplicado),
  });
  if (dupErr) {
    res.status(dupErr.status).json({ code: dupErr.code, message: dupErr.message });
    return;
  }

  const ctrlEstoque = controla_estoque !== undefined ? (Number(controla_estoque) === 0 ? 0 : 1) : 1;

  if (tenantId === 1) {
    await pool.query(
      `UPDATE cad_produtos
       SET nome_produto=?, cod_barra=?, unidade=?, id_tipo=?,
           vr_compra=?, vr_venda=?, vr_venda_2=?, estoque=?, controla_estoque=?
       WHERE id=?`,
      [nomeNorm, codNorm, unidade, id_tipo, vr_compra, vr_venda, vr_venda_2, estoque, ctrlEstoque, prodId]
    );
  } else {
    await pool.query(
      `UPDATE cad_produtos
       SET nome_produto=?, cod_barra=?, unidade=?, id_tipo=?,
           vr_compra=?, vr_venda=?, vr_venda_2=?, controla_estoque=?
       WHERE id=?`,
      [nomeNorm, codNorm, unidade, id_tipo, vr_compra, vr_venda, vr_venda_2, ctrlEstoque, prodId]
    );
  }
  if (ctrlEstoque === 1 && estoque !== undefined && !isNaN(Number(estoque))) {
    await pool.query(
      `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE saldo = VALUES(saldo)`,
      [prodId, tenantId, Number(estoque)]
    );
  }
  res.json({ ok: true });
});

router.post('/products', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const {
    nome_produto, cod_barra, unidade, id_tipo,
    vr_compra, vr_venda, vr_venda_2, estoque,
    controla_estoque, confirmar_nome_duplicado,
  } = req.body;

  const nomeNorm = normalizeProductText(nome_produto);
  const codNorm = normalizeProductText(cod_barra);

  const dupErr = await validateProductUniqueness({
    nome_produto: nomeNorm,
    cod_barra: codNorm,
    confirmar_nome_duplicado: Boolean(confirmar_nome_duplicado),
  });
  if (dupErr) {
    res.status(dupErr.status).json({ code: dupErr.code, message: dupErr.message });
    return;
  }

  const ctrlEstoque = controla_estoque !== undefined ? (Number(controla_estoque) === 0 ? 0 : 1) : 1;
  const estoqueInicial = Number(estoque ?? 0) || 0;
  // Só grava em cad_produtos.estoque se estiver na loja 1; nas demais lojas grava 0 para não vazar saldo para o fallback da loja 1
  const estoqueGlobal = tenantId === 1 ? estoqueInicial : 0;

  const [result] = await pool.query<any>(
    `INSERT INTO cad_produtos
       (nome_produto, cod_barra, unidade, id_tipo, vr_compra, vr_venda, vr_venda_2, estoque, controla_estoque, inativo)
     VALUES (?,?,?,?,?,?,?,?,?,0)`,
    [nomeNorm, codNorm, unidade, id_tipo ?? 1, vr_compra ?? 0, vr_venda ?? 0, vr_venda_2 ?? 0, estoqueGlobal, ctrlEstoque]
  );
  const newId = result.insertId;
  if (ctrlEstoque === 1) {
    await pool.query(
      `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE saldo = VALUES(saldo)`,
      [newId, tenantId, estoqueInicial]
    );
  }
  res.status(201).json({ id: newId });
});

router.patch('/products/:id/toggle', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const prodId = Number(req.params.id);

  const [[row]] = await pool.query<any>(
    `SELECT COALESCE(pst.inativo, p.inativo) AS atual_inativo,
            COALESCE(pst.saldo, IF(? = 1, p.estoque, 0)) AS saldo_atual
     FROM cad_produtos p
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     WHERE p.id = ?`,
    [tenantId, tenantId, prodId]
  );
  if (!row) {
    res.status(404).json({ message: 'Produto não encontrado' });
    return;
  }

  const novoInativo = Number(row.atual_inativo) === 0 ? 1 : 0;
  await pool.query(
    `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo, inativo, excluido)
     VALUES (?, ?, ?, ?, 0)
     ON DUPLICATE KEY UPDATE inativo = VALUES(inativo), excluido = 0`,
    [prodId, tenantId, Number(row.saldo_atual ?? 0), novoInativo]
  );
  res.json({ ok: true, inativo: novoInativo });
});

router.delete('/products/:id', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const prodId = Number(req.params.id);

  // Exclui/oculta o produto apenas no tenant atual, preservando nas demais lojas e no histórico de vendas/OS
  await pool.query(
    `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo, inativo, excluido)
     VALUES (?, ?, 0, 1, 1)
     ON DUPLICATE KEY UPDATE saldo = 0, inativo = 1, excluido = 1`,
    [prodId, tenantId]
  );
  res.status(204).end();
});

// tipo: 'entrada' (+qty) | 'saida' (-qty) | 'ajuste' (valor absoluto)
router.patch('/products/:id/estoque', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const prodId = Number(req.params.id);
  const { tipo, quantidade } = req.body as { tipo: string; quantidade: number };
  if (!['entrada', 'saida', 'ajuste'].includes(tipo) || isNaN(Number(quantidade)) || Number(quantidade) < 0) {
    res.status(400).json({ message: 'Parâmetros inválidos' });
    return;
  }
  const qty = Number(quantidade);

  const [[row]] = await pool.query<any>(
    `SELECT COALESCE(pst.saldo, IF(? = 1, p.estoque, 0)) AS saldo
     FROM cad_produtos p
     LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
     WHERE p.id = ?`,
    [tenantId, tenantId, prodId]
  );
  if (!row) { res.status(404).json({ message: 'Produto não encontrado' }); return; }

  const atual = Number(row.saldo);
  const novoSaldo =
    tipo === 'ajuste'  ? qty :
    tipo === 'entrada' ? atual + qty :
    Math.max(0, atual - qty);

  await pool.query(
    `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE saldo = VALUES(saldo)`,
    [prodId, tenantId, novoSaldo]
  );

  if (tenantId === 1) {
    await pool.query('UPDATE cad_produtos SET estoque = ? WHERE id = ?', [novoSaldo, prodId]);
  }

  res.json({ estoque: novoSaldo });
});

// ── CLIENTES ─────────────────────────────────────────────────────────────────

router.get('/clients', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const search = String(req.query.search ?? '').trim();
  const page   = Math.max(1, Number(req.query.page ?? 1));
  const limit  = 50;
  const offset = (page - 1) * limit;

  const user = req.user as JwtPayload | undefined;
  const isOwnerAll = user?.role === 'owner' && !req.headers['x-tenant-id'];

  let tenantJoin = '';
  const tenantParams: any[] = [];
  if (!isOwnerAll) {
    tenantJoin = 'INNER JOIN cliente_tenant ct ON ct.cliente_id = c.id AND ct.tenant_id = ?';
    tenantParams.push(tenantId);
  }

  const whereParts: string[] = [];
  const searchParams: any[] = [];
  if (search.length >= 2) {
    whereParts.push('(c.nome_cliente LIKE ? OR c.cpf_cnpj LIKE ? OR c.telefone LIKE ? OR c.celular LIKE ?)');
    searchParams.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  const where = whereParts.length ? 'WHERE ' + whereParts.join(' AND ') : '';

  const [[{ total }]] = await pool.query<any>(
    `SELECT COUNT(DISTINCT c.id) as total FROM cad_clientes c ${tenantJoin} ${where}`,
    [...tenantParams, ...searchParams]
  );
  const [rows] = await pool.query<any>(
    `SELECT DISTINCT c.id, c.nome_cliente, c.cpf_cnpj, c.telefone, c.celular,
            c.email, c.cep, c.endereco, c.bairro, c.cidade, c.uf, c.inativo
     FROM cad_clientes c
     ${tenantJoin}
     ${where}
     ORDER BY c.nome_cliente LIMIT ? OFFSET ?`,
    [...tenantParams, ...searchParams, limit, offset]
  );

  res.json({ data: rows, total, page, pages: Math.ceil(total / limit) });
});

router.put('/clients/:id', async (req, res) => {
  const user = req.user as JwtPayload | undefined;
  const tenantId = getAdminTenantId(req);

  if (user?.role !== 'owner') {
    const [ct] = await pool.query<any>(
      'SELECT 1 FROM cliente_tenant WHERE cliente_id = ? AND tenant_id = ?',
      [req.params.id, tenantId]
    );
    if (!ct.length) {
      res.status(403).json({ message: 'Sem permissão para alterar cliente de outra loja' });
      return;
    }
  }

  const { nome_cliente, cpf_cnpj, telefone, celular, email, cep, endereco, bairro, cidade, uf } = req.body;
  await pool.query(
    `UPDATE cad_clientes
     SET nome_cliente=?, cpf_cnpj=?, telefone=?, celular=?,
         email=?, cep=?, endereco=?, bairro=?, cidade=?, uf=?
     WHERE id=?`,
    [nome_cliente, cpf_cnpj, telefone, celular, email, cep, endereco, bairro, cidade, uf, req.params.id]
  );
  res.json({ ok: true });
});

router.post('/clients', async (req, res) => {
  const tenantId = getAdminTenantId(req);
  const { nome_cliente, cpf_cnpj, telefone, celular, email, cep, endereco, bairro, cidade, uf } = req.body;
  const [result] = await pool.query<any>(
    `INSERT INTO cad_clientes
       (nome_cliente, cpf_cnpj, telefone, celular, email, cep, endereco, bairro, cidade, uf, inativo)
     VALUES (?,?,?,?,?,?,?,?,?,?,0)`,
    [nome_cliente, cpf_cnpj, telefone, celular, email, cep, endereco, bairro, cidade, uf]
  );
  const newClientId = result.insertId;
  await pool.query(
    'INSERT IGNORE INTO cliente_tenant (cliente_id, tenant_id) VALUES (?, ?)',
    [newClientId, tenantId]
  ).catch(() => {});

  res.status(201).json({ id: newClientId });
});

router.patch('/clients/:id/toggle', async (req, res) => {
  const user = req.user as JwtPayload | undefined;
  const tenantId = getAdminTenantId(req);

  if (user?.role !== 'owner') {
    const [ct] = await pool.query<any>(
      'SELECT 1 FROM cliente_tenant WHERE cliente_id = ? AND tenant_id = ?',
      [req.params.id, tenantId]
    );
    if (!ct.length) {
      res.status(403).json({ message: 'Sem permissão para alterar cliente de outra loja' });
      return;
    }
  }

  await pool.query(
    'UPDATE cad_clientes SET inativo = IF(inativo=0,1,0) WHERE id=?',
    [req.params.id]
  );
  res.json({ ok: true });
});

router.delete('/clients/:id', async (req, res) => {
  const user = req.user as JwtPayload | undefined;
  const tenantId = getAdminTenantId(req);

  if (user?.role !== 'owner') {
    const [ct] = await pool.query<any>(
      'SELECT 1 FROM cliente_tenant WHERE cliente_id = ? AND tenant_id = ?',
      [req.params.id, tenantId]
    );
    if (!ct.length) {
      res.status(403).json({ message: 'Sem permissão para excluir cliente de outra loja' });
      return;
    }
  }

  await pool.query('DELETE FROM cliente_tenant WHERE cliente_id = ?', [req.params.id]).catch(() => {});
  await pool.query('DELETE FROM cad_clientes WHERE id=?', [req.params.id]);
  res.status(204).end();
});

// ── INSTALAÇÕES ──────────────────────────────────────────────────────────────

router.get('/instalacoes', async (_req, res) => {
  const [rows] = await pool.query<any>(
    'SELECT id, nome, sigla, ordem FROM instalacoes ORDER BY ordem, id'
  );
  res.json(rows);
});

router.post('/instalacoes', async (req, res) => {
  const { nome, sigla, ordem } = req.body as { nome: string; sigla: string; ordem?: number };
  if (!nome?.trim() || !sigla?.trim()) {
    res.status(400).json({ message: 'Nome e sigla são obrigatórios' });
    return;
  }
  const [result] = await pool.query<any>(
    'INSERT INTO instalacoes (nome, sigla, ordem) VALUES (?, ?, ?)',
    [nome.trim(), sigla.trim().toUpperCase(), ordem ?? 0]
  );
  res.status(201).json({ id: result.insertId, nome: nome.trim(), sigla: sigla.trim().toUpperCase(), ordem: ordem ?? 0 });
});

router.put('/instalacoes/:id', async (req, res) => {
  const { nome, sigla, ordem } = req.body as { nome?: string; sigla?: string; ordem?: number };
  if (!nome?.trim() || !sigla?.trim()) {
    res.status(400).json({ message: 'Nome e sigla são obrigatórios' });
    return;
  }
  await pool.query(
    'UPDATE instalacoes SET nome = ?, sigla = ?, ordem = ? WHERE id = ?',
    [nome.trim(), sigla.trim().toUpperCase(), Number(ordem) || 0, req.params.id]
  );
  res.json({
    id: Number(req.params.id),
    nome: nome.trim(),
    sigla: sigla.trim().toUpperCase(),
    ordem: Number(ordem) || 0,
  });
});

router.delete('/instalacoes/:id', async (req, res) => {
  await pool.query('DELETE FROM produto_instalacao WHERE instalacao_id = ?', [req.params.id]);
  await pool.query('UPDATE os_order_items SET instalacao_id = NULL WHERE instalacao_id = ?', [req.params.id]);
  await pool.query('DELETE FROM instalacoes WHERE id = ?', [req.params.id]);
  res.status(204).end();
});

router.get('/products/:id/instalacoes', async (req, res) => {
  const [rows] = await pool.query<any>(
    'SELECT instalacao_id FROM produto_instalacao WHERE produto_id = ?',
    [req.params.id]
  );
  res.json((rows as any[]).map((r: any) => r.instalacao_id as number));
});

router.put('/products/:id/instalacoes', async (req, res) => {
  const { ids } = req.body as { ids: number[] };
  const prodId = Number(req.params.id);
  await pool.query('DELETE FROM produto_instalacao WHERE produto_id = ?', [prodId]);
  if (Array.isArray(ids) && ids.length > 0) {
    const values = ids.map(iid => [prodId, iid]);
    await pool.query('INSERT INTO produto_instalacao (produto_id, instalacao_id) VALUES ?', [values]);
  }
  res.status(204).end();
});

// ── TIPOS DE PRODUTOS ────────────────────────────────────────────────────────

router.get('/product-types', async (_req, res) => {
  const [rows] = await pool.query<any>(
    `SELECT t.id, t.nome_tipo, COALESCE(t.is_service, 0) AS is_service,
            COUNT(p.id) AS total_produtos
     FROM cad_produtos_tipo t
     LEFT JOIN cad_produtos p ON p.id_tipo = t.id
     GROUP BY t.id, t.nome_tipo, t.is_service
     ORDER BY t.nome_tipo ASC`
  );
  res.json(rows.map((r: any) => ({
    id: Number(r.id),
    nome_tipo: r.nome_tipo,
    is_service: Number(r.is_service ?? 0),
    total_produtos: Number(r.total_produtos ?? 0),
  })));
});

router.post('/product-types', async (req, res) => {
  const { nome_tipo, is_service } = req.body as { nome_tipo?: string; is_service?: number | boolean };
  const nome = nome_tipo?.trim();
  if (!nome) {
    res.status(400).json({ message: 'O nome do tipo é obrigatório' });
    return;
  }
  const [existing] = await pool.query<any>(
    'SELECT id FROM cad_produtos_tipo WHERE LOWER(TRIM(nome_tipo)) = LOWER(?)',
    [nome]
  );
  if (existing.length > 0) {
    res.status(400).json({ message: 'Já existe um tipo de produto com este nome' });
    return;
  }
  const isServ = is_service ? 1 : 0;
  const [result] = await pool.query<any>(
    'INSERT INTO cad_produtos_tipo (nome_tipo, is_service) VALUES (?, ?)',
    [nome.toUpperCase(), isServ]
  );
  res.status(201).json({
    id: result.insertId,
    nome_tipo: nome.toUpperCase(),
    is_service: isServ,
    total_produtos: 0,
  });
});

router.put('/product-types/:id', async (req, res) => {
  const id = Number(req.params.id);
  const { nome_tipo, is_service } = req.body as { nome_tipo?: string; is_service?: number | boolean };
  const nome = nome_tipo?.trim();
  if (!nome) {
    res.status(400).json({ message: 'O nome do tipo é obrigatório' });
    return;
  }
  const [existing] = await pool.query<any>(
    'SELECT id FROM cad_produtos_tipo WHERE LOWER(TRIM(nome_tipo)) = LOWER(?) AND id <> ?',
    [nome, id]
  );
  if (existing.length > 0) {
    res.status(400).json({ message: 'Já existe outro tipo de produto com este nome' });
    return;
  }
  const isServ = is_service ? 1 : 0;
  await pool.query(
    'UPDATE cad_produtos_tipo SET nome_tipo = ?, is_service = ? WHERE id = ?',
    [nome.toUpperCase(), isServ, id]
  );
  res.json({
    id,
    nome_tipo: nome.toUpperCase(),
    is_service: isServ,
  });
});

router.delete('/product-types/:id', async (req, res) => {
  const id = Number(req.params.id);
  const [[{ total }]] = await pool.query<any>(
    'SELECT COUNT(*) as total FROM cad_produtos WHERE id_tipo = ?',
    [id]
  );
  if (Number(total) > 0) {
    res.status(400).json({
      message: `Não é possível excluir este tipo porque existem ${total} produto(s) associado(s) a ele. Reclassifique os produtos antes de excluir.`,
    });
    return;
  }
  await pool.query('DELETE FROM cad_produtos_tipo WHERE id = ?', [id]);
  res.status(204).end();
});

// ── Detecção e Mesclagem de Produtos Duplicados ───────────────────────────────
router.get('/products/duplicates', async (req, res) => {
  const mode = String(req.query.mode ?? 'all'); // 'all' | 'name' | 'code'

  try {
    const groups: Array<{
      key: string;
      matchType: 'name' | 'code';
      label: string;
      items: any[];
    }> = [];

    const allIds = new Set<number>();
    const rawGroups: Array<{ key: string; matchType: 'name' | 'code'; label: string; ids: number[] }> = [];

    if (mode === 'all' || mode === 'name') {
      const [nameRows] = await pool.query<any>(
        `SELECT
           REGEXP_REPLACE(UPPER(TRIM(nome_produto)), '[[:space:]]+', ' ') AS nome_norm,
           GROUP_CONCAT(id ORDER BY id ASC SEPARATOR ',') AS ids
         FROM cad_produtos
         GROUP BY nome_norm
         HAVING COUNT(*) > 1
         ORDER BY nome_norm ASC
         LIMIT 200`
      );
      for (const r of nameRows) {
        const ids = String(r.ids).split(',').map(Number).filter((n: number) => n > 0);
        if (ids.length > 1) {
          ids.forEach((id: number) => allIds.add(id));
          rawGroups.push({
            key: `name:${r.nome_norm}`,
            matchType: 'name',
            label: String(r.nome_norm),
            ids,
          });
        }
      }
    }

    if (mode === 'all' || mode === 'code') {
      const [codeRows] = await pool.query<any>(
        `SELECT
           LOWER(TRIM(cod_barra)) AS cod_norm,
           GROUP_CONCAT(id ORDER BY id ASC SEPARATOR ',') AS ids
         FROM cad_produtos
         WHERE cod_barra IS NOT NULL AND TRIM(cod_barra) != ''
         GROUP BY cod_norm
         HAVING COUNT(*) > 1
         ORDER BY cod_norm ASC
         LIMIT 200`
      );
      for (const r of codeRows) {
        const ids = String(r.ids).split(',').map(Number).filter((n: number) => n > 0);
        if (ids.length > 1) {
          ids.forEach((id: number) => allIds.add(id));
          rawGroups.push({
            key: `code:${r.cod_norm}`,
            matchType: 'code',
            label: String(r.cod_norm),
            ids,
          });
        }
      }
    }

    if (allIds.size > 0) {
      const idList = Array.from(allIds);
      const [prodRows] = await pool.query<any>(
        `SELECT id, nome_produto, cod_barra, unidade, vr_compra, vr_venda, estoque, inativo
         FROM cad_produtos
         WHERE id IN (?)`,
        [idList]
      );
      const [saldoRows] = await pool.query<any>(
        `SELECT pst.produto_id, pst.tenant_id, t.nome AS loja_nome, pst.saldo, pst.inativo, pst.excluido
         FROM produto_saldo_tenant pst
         JOIN tenants t ON t.id = pst.tenant_id
         WHERE pst.produto_id IN (?)
         ORDER BY pst.tenant_id ASC`,
        [idList]
      );

      const saldoMap = new Map<number, Array<{ tenant_id: number; loja_nome: string; saldo: number; inativo: number; excluido: number }>>();
      for (const s of saldoRows) {
        const pid = Number(s.produto_id);
        if (!saldoMap.has(pid)) saldoMap.set(pid, []);
        saldoMap.get(pid)!.push({
          tenant_id: Number(s.tenant_id),
          loja_nome: String(s.loja_nome),
          saldo: Number(s.saldo ?? 0),
          inativo: Number(s.inativo ?? 0),
          excluido: Number(s.excluido ?? 0),
        });
      }

      const prodMap = new Map<number, any>();
      for (const p of prodRows) {
        const pid = Number(p.id);
        prodMap.set(pid, {
          id: pid,
          nome_produto: p.nome_produto,
          cod_barra: p.cod_barra ?? '',
          unidade: p.unidade ?? 'UN',
          vr_compra: Number(p.vr_compra ?? 0),
          vr_venda: Number(p.vr_venda ?? 0),
          estoque: Number(p.estoque ?? 0),
          inativo: Number(p.inativo ?? 0),
          saldos: saldoMap.get(pid) ?? [],
        });
      }

      for (const rg of rawGroups) {
        const items = rg.ids.map(id => prodMap.get(id)).filter(Boolean);
        if (items.length > 1) {
          groups.push({
            key: rg.key,
            matchType: rg.matchType,
            label: rg.label,
            items,
          });
        }
      }
    }

    res.json({
      groups,
      summary: {
        totalGroups: groups.length,
        byName: groups.filter(g => g.matchType === 'name').length,
        byCode: groups.filter(g => g.matchType === 'code').length,
      },
    });
  } catch (err: any) {
    console.error('[duplicates] Erro ao buscar duplicados:', err);
    res.status(500).json({ message: err?.message || 'Erro ao buscar produtos duplicados' });
  }
});

router.post('/products/merge', async (req, res) => {
  const primaryId = Number(req.body?.primaryId);
  const rawDupIds: unknown[] = Array.isArray(req.body?.duplicateIds) ? req.body.duplicateIds : [];
  const duplicateIds = Array.from(new Set(
    rawDupIds.map(Number).filter(id => Number.isInteger(id) && id > 0 && id !== primaryId)
  ));

  if (!Number.isInteger(primaryId) || primaryId <= 0 || duplicateIds.length === 0) {
    res.status(400).json({ message: 'Informe um produto principal e ao menos um duplicado para mesclar.' });
    return;
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[primaryProd]] = await conn.query<any>(
      'SELECT id, nome_produto, estoque FROM cad_produtos WHERE id = ? FOR UPDATE',
      [primaryId]
    );
    if (!primaryProd) {
      await conn.rollback();
      res.status(404).json({ message: 'Produto principal não encontrado.' });
      return;
    }

    for (const dupId of duplicateIds) {
      const [[dupProd]] = await conn.query<any>(
        'SELECT id, estoque, inativo FROM cad_produtos WHERE id = ? FOR UPDATE',
        [dupId]
      );
      if (!dupProd) continue;

      const [dupSaldos] = await conn.query<any>(
        'SELECT tenant_id, saldo, inativo FROM produto_saldo_tenant WHERE produto_id = ?',
        [dupId]
      );

      // Migra/soma saldos por tenant para o produto principal
      for (const s of dupSaldos as any[]) {
        await conn.query(
          `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo, inativo, excluido)
           VALUES (?, ?, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             saldo = produto_saldo_tenant.saldo + VALUES(saldo),
             excluido = 0`,
          [primaryId, Number(s.tenant_id), Number(s.saldo ?? 0), Number(s.inativo ?? 0)]
        );
      }

      // Caso o duplicado tenha saldo legado na loja 1 sem registro em produto_saldo_tenant
      const hasTenant1 = (dupSaldos as any[]).some(s => Number(s.tenant_id) === 1);
      if (!hasTenant1 && Number(dupProd.estoque ?? 0) > 0) {
        await conn.query(
          `INSERT INTO produto_saldo_tenant (produto_id, tenant_id, saldo, inativo, excluido)
           VALUES (?, 1, ?, ?, 0)
           ON DUPLICATE KEY UPDATE
             saldo = produto_saldo_tenant.saldo + VALUES(saldo),
             excluido = 0`,
          [primaryId, Number(dupProd.estoque), Number(dupProd.inativo ?? 0)]
        );
      }

      await conn.query('DELETE FROM produto_saldo_tenant WHERE produto_id = ?', [dupId]);

      // Reaponta históricos e vínculos
      await conn.query('UPDATE mv_vendas_movimento SET id_produto = ? WHERE id_produto = ?', [primaryId, dupId]);
      await conn.query('UPDATE estoque_movimentacoes SET produto_id = ? WHERE produto_id = ?', [primaryId, dupId]);
      await conn.query('UPDATE os_order_items SET product_id = ? WHERE product_id = ?', [primaryId, dupId]);

      await conn.query(
        'INSERT IGNORE INTO produto_instalacao (produto_id, instalacao_id) SELECT ?, instalacao_id FROM produto_instalacao WHERE produto_id = ?',
        [primaryId, dupId]
      );
      await conn.query('DELETE FROM produto_instalacao WHERE produto_id = ?', [dupId]);

      await conn.query(
        'UPDATE IGNORE cad_produtos_fornecedores SET id_produto = ? WHERE id_produto = ?',
        [primaryId, dupId]
      );
      await conn.query('DELETE FROM cad_produtos_fornecedores WHERE id_produto = ?', [dupId]);

      // Remove o produto duplicado
      await conn.query('DELETE FROM cad_produtos WHERE id = ?', [dupId]);
    }

    // Sincroniza cad_produtos.estoque com o saldo da loja 1 (matriz)
    const [[t1Saldo]] = await conn.query<any>(
      'SELECT saldo FROM produto_saldo_tenant WHERE produto_id = ? AND tenant_id = 1',
      [primaryId]
    );
    if (t1Saldo) {
      await conn.query('UPDATE cad_produtos SET estoque = ? WHERE id = ?', [Number(t1Saldo.saldo ?? 0), primaryId]);
    }

    await conn.commit();
    res.json({ ok: true, primaryId, mergedIds: duplicateIds });
  } catch (err: any) {
    await conn.rollback();
    console.error('[merge] Erro ao mesclar produtos:', err);
    res.status(500).json({ message: err?.message || 'Erro ao mesclar produtos' });
  } finally {
    conn.release();
  }
});

export default router;
