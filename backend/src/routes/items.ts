import { Router, Request, Response } from 'express';
import { pool } from '../db';
import { requireAuth, type JwtPayload } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

router.get('/', async (req: Request, res: Response) => {
  const search = String(req.query.search ?? '').trim();

  if (search.length < 2) {
    res.json([]);
    return;
  }

  const user = req.user as JwtPayload | undefined;
  const tenantHeader = Number(req.headers['x-tenant-id']);
  let tenantId = 1;
  if (user) {
    if (user.role === 'owner') {
      tenantId = tenantHeader > 0 ? tenantHeader : 1;
    } else {
      tenantId = (tenantHeader > 0 && user.tenantIds?.includes(tenantHeader))
        ? tenantHeader
        : (user.tenantId ?? user.tenantIds?.[0] ?? 1);
    }
  } else {
    tenantId = tenantHeader > 0 ? tenantHeader : 1;
  }

  try {
    const terms = search.split(/\s+/).filter(Boolean);
    const singleTerm = terms.length === 1 ? terms[0] : null;
    const isNumeric = singleTerm !== null && /^\d+$/.test(singleTerm);
    const idPrefixMatch = singleTerm !== null ? /^ID0*(\d+)$/i.exec(singleTerm) : null;
    const numericId = isNumeric
      ? Number(singleTerm)
      : (idPrefixMatch ? Number(idPrefixMatch[1]) : null);
    const strippedZeros = isNumeric && Number(singleTerm) > 0 ? String(Number(singleTerm)) : null;

    let whereSearch = '';
    const searchParams: any[] = [];

    if (singleTerm !== null && numericId !== null) {
      whereSearch = '(p.nome_produto LIKE ? OR p.cod_barra LIKE ? OR p.id = ?)';
      searchParams.push(`%${singleTerm}%`, `%${singleTerm}%`, numericId);
    } else {
      whereSearch = terms.map(() => '(p.nome_produto LIKE ? OR p.cod_barra LIKE ?)').join(' AND ');
      searchParams.push(...terms.flatMap(t => [`%${t}%`, `%${t}%`]));
    }

    const exactCode = search.trim();
    const orderParams: any[] = [exactCode];
    let strippedZeroCase = '';
    if (strippedZeros !== null) {
      strippedZeroCase = `WHEN TRIM(LEADING '0' FROM TRIM(p.cod_barra)) = ? THEN 0`;
      orderParams.push(strippedZeros);
    }
    orderParams.push(`${exactCode}%`);
    let numericIdCase = '';
    if (numericId !== null) {
      numericIdCase = `WHEN p.id = ? THEN 2`;
      orderParams.push(numericId);
    }
    orderParams.push(`%${exactCode}%`);

    const [rows] = await pool.query<any>(
      `SELECT
         p.id,
         COALESCE(NULLIF(TRIM(p.cod_barra), ''), CONCAT('ID', LPAD(p.id, 6, '0'))) AS code,
         CONVERT(p.nome_produto USING utf8mb4) AS description,
         CASE WHEN COALESCE(t.is_service, 0) = 1 OR p.id_tipo IN (2, 9) THEN 'service' ELSE 'part' END AS type,
         CAST(p.vr_venda  AS DECIMAL(18,4)) AS unitPrice,
         CAST(COALESCE(pst.saldo, IF(? = 1, p.estoque, 0)) AS DECIMAL(18,4)) AS stock,
         COALESCE(p.controla_estoque, 1)    AS controlaEstoque
       FROM cad_produtos p
       LEFT JOIN cad_produtos_tipo t ON t.id = p.id_tipo
       LEFT JOIN produto_saldo_tenant pst ON pst.produto_id = p.id AND pst.tenant_id = ?
       WHERE COALESCE(pst.inativo, p.inativo) = 0
         AND COALESCE(pst.excluido, 0) = 0
         AND (${whereSearch})
       ORDER BY
         CASE
           WHEN LOWER(TRIM(p.cod_barra)) = LOWER(?) THEN 0
           ${strippedZeroCase}
           WHEN LOWER(TRIM(p.cod_barra)) LIKE LOWER(?) THEN 1
           ${numericIdCase}
           WHEN LOWER(TRIM(p.cod_barra)) LIKE LOWER(?) THEN 3
           ELSE 4
         END,
         p.nome_produto
       LIMIT 50`,
      [tenantId, tenantId, ...searchParams, ...orderParams],
    );

    const products = (rows as Record<string, unknown>[]).map(r => ({
      id: r.id as number,
      code: r.code as string,
      description: r.description as string,
      type: r.type as string,
      unitPrice: Number(r.unitPrice),
      stock: Number(r.stock),
      controlaEstoque: Number(r.controlaEstoque ?? 1) === 1,
    }));

    // Buscar instalações separadamente para evitar problemas com JSON_ARRAYAGG
    const instMap = new Map<number, { id: number; sigla: string; nome: string }[]>();
    if (products.length > 0) {
      const ids = products.map(p => p.id);
      const placeholders = ids.map(() => '?').join(',');
      const [instRows] = await pool.query<any>(
        `SELECT pit.produto_id, i.id, i.sigla, i.nome
         FROM produto_instalacao pit
         JOIN instalacoes i ON i.id = pit.instalacao_id
         WHERE pit.produto_id IN (${placeholders})
         ORDER BY i.ordem`,
        ids,
      );
      for (const row of instRows as Record<string, unknown>[]) {
        const pid = row.produto_id as number;
        if (!instMap.has(pid)) instMap.set(pid, []);
        instMap.get(pid)!.push({
          id: row.id as number,
          sigla: row.sigla as string,
          nome: row.nome as string,
        });
      }
    }

    const items = products.map(p => ({
      ...p,
      instalacoes: instMap.get(p.id) ?? [],
    }));

    res.json(items);
  } catch (err) {
    console.error('GET /items error:', err);
    res.status(500).json({ message: 'Erro ao buscar itens no catálogo' });
  }
});

export default router;
