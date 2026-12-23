import { NextRequest, NextResponse } from 'next/server';
import { getPool, query, queryOne } from '@/lib/db';
import { requireUser, type SessionUser } from '@/lib/session';
import { modulosDisponiveis } from '@/lib/aurox-modulos-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

type Scope = {
  actor: SessionUser;
  empresaId: number;
  escopoTipo: 'empresa' | 'vendedor';
  escopoId: number;
};

function positive(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function localToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((x) => x.type === type)?.value || '';
  return part('year') + '-' + part('month') + '-' + part('day');
}

function shiftDate(value: string, days: number): string {
  const date = new Date(value + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function previousCompleteWeek() {
  const today = localToday();
  const date = new Date(today + 'T12:00:00Z');
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - weekday + 1);
  const currentMonday = date.toISOString().slice(0, 10);
  const inicio = shiftDate(currentMonday, -7);
  const fim = shiftDate(inicio, 6);
  const prazoEmissao = shiftDate(fim, 5);
  return {
    hoje: today,
    inicio,
    fim,
    prazoEmissao,
    janelaAberta: today <= prazoEmissao,
    proximaSemanaInicio: currentMonday,
  };
}

async function resolveScope(
  req: NextRequest,
  actor: SessionUser,
  requestedCompanyOverride?: unknown,
): Promise<Scope | NextResponse> {
  const role = String(actor.tipo || '').toLowerCase();
  const requestedCompany = positive(
    requestedCompanyOverride ?? req.nextUrl.searchParams.get('empresa_id'),
  );

  if (role === 'vendedor') {
    const empresaId = positive(actor.empresa_id);
    const vendedorId = positive(actor.vendedor_id);
    if (!empresaId || !vendedorId) return json({ error: 'Vendedor sem empresa ou vínculo comercial.' }, 403);
    if (requestedCompany && requestedCompany !== empresaId) {
      return json({ error: 'O vendedor só pode consultar a própria empresa.' }, 403);
    }
    const valid = await queryOne(
      'SELECT id FROM public.vendedores WHERE id = $1 AND empresa_id = $2 AND COALESCE(ativo, TRUE) = TRUE',
      [vendedorId, empresaId],
    );
    if (!valid) return json({ error: 'Vínculo do vendedor não localizado nesta empresa.' }, 403);
    return { actor, empresaId, escopoTipo: 'vendedor', escopoId: vendedorId };
  }

  if (role !== 'admin' && role !== 'superadmin') {
    return json({ error: 'Relatórios disponíveis apenas para administradores e vendedores.' }, 403);
  }

  const empresaId = role === 'superadmin' ? requestedCompany : positive(actor.empresa_id);
  if (!empresaId) return json({ error: 'Selecione uma empresa para consultar os relatórios.' }, 400);
  if (role === 'admin' && requestedCompany && requestedCompany !== empresaId) {
    return json({ error: 'Uma conta administradora não pode consultar outra empresa.' }, 403);
  }

  // Superadmin pode consultar também empresas inativas; usuários comuns
  // já têm a própria empresa validada por requireUser.
  const empresa = await queryOne(
    'SELECT id FROM public.empresas WHERE id = $1',
    [empresaId],
  );
  if (!empresa) return json({ error: 'Empresa inexistente ou inativa.' }, 404);

  return { actor, empresaId, escopoTipo: 'empresa', escopoId: 0 };
}

async function authorize(req: NextRequest, requestedCompanyOverride?: unknown): Promise<Scope | NextResponse> {
  const actor = await requireUser(req);
  if (!actor) return json({ error: 'Não autenticado.' }, 401);
  return resolveScope(req, actor, requestedCompanyOverride);
}

async function modulesFor(scope: Scope) {
  if (scope.escopoTipo === 'vendedor') return { financeiro: false, fiscal: false };
  // Até o superadmin consulta os módulos realmente contratados pela empresa escolhida.
  const moduleActor = scope.actor.tipo === 'superadmin'
    ? { tipo: 'admin', empresa_id: scope.empresaId }
    : scope.actor;
  const active = new Set(await modulosDisponiveis(moduleActor));
  const financeiro = active.has('financeiro');
  return { financeiro, fiscal: financeiro && active.has('fiscal') };
}

const REPORT_SQL = [
  "WITH base AS MATERIALIZED (",
  "  SELECT l.id, l.data_lead::date AS dia, l.vendedor_id,",
  "    COALESCE(v.nome, 'Sem vendedor') AS vendedor_nome, v.loja,",
  "    COALESCE(NULLIF(tr.origem, ''), NULLIF(o.nome, ''), 'Não identificada') AS origem,",
  "    CASE WHEN LENGTH(TRIM(COALESCE(l.nome_lead, ''))) > 2 THEN 25 ELSE 0 END +",
  "    CASE WHEN LENGTH(REGEXP_REPLACE(COALESCE(l.telefone, ''), '[^0-9]', '', 'g')) >= 10",
  "          OR COALESCE(l.email, '') LIKE '%@%.%' THEN 25 ELSE 0 END +",
  "    CASE WHEN LENGTH(TRIM(COALESCE(l.produto_interesse, ''))) > 2 THEN 25 ELSE 0 END +",
  "    CASE WHEN LENGTH(TRIM(COALESCE(NULLIF(l.observacao, ''), NULLIF(tr.mensagem, '')))) > 2 THEN 25 ELSE 0 END AS qualidade,",
  "    COALESCE(l.respondeu, FALSE) AS respondeu,",
  "    COALESCE(l.gerou_ficha, FALSE) AS gerou_ficha,",
  "    COALESCE(l.aprovado, FALSE) AS aprovado,",
  "    (COALESCE(l.venda_concluida, FALSE) OR l.data_venda IS NOT NULL) AS vendido",
  "  FROM public.leads l",
  "  LEFT JOIN public.vendedores v ON v.id = l.vendedor_id AND v.empresa_id = $1",
  "  LEFT JOIN LATERAL (SELECT t.origem, t.mensagem FROM public.triagem t",
  "    WHERE t.empresa_id = $1 AND t.lead_id = l.id ORDER BY t.id ASC LIMIT 1) tr ON TRUE",
  "  LEFT JOIN public.origens_lead o ON o.id = l.origem_id",
  "  WHERE l.empresa_id = $1",
  "    AND l.data_lead::date BETWEEN $4::date AND $5::date",
  "    AND ($3::integer IS NULL OR l.vendedor_id = $3::integer)",
  "),",
  "company AS (",
  "  SELECT e.id, e.nome, e.telefone,",
  "    (SELECT COUNT(*)::int FROM public.lojas x WHERE x.empresa_id = e.id AND COALESCE(x.ativo, TRUE)) AS lojas_ativas,",
  "    (SELECT COUNT(*)::int FROM public.usuarios u WHERE u.empresa_id = e.id",
  "      AND COALESCE(u.ativo, TRUE) AND LOWER(COALESCE(u.status, 'ativo')) = 'ativo') AS usuarios_ativos",
  "  FROM public.empresas e WHERE e.id = $1",
  "),",
  "lead_summary AS (",
  "  SELECT COUNT(*)::int AS total,",
  "    COUNT(*) FILTER (WHERE respondeu)::int AS respondidos,",
  "    COUNT(*) FILTER (WHERE gerou_ficha)::int AS fichas,",
  "    COUNT(*) FILTER (WHERE aprovado)::int AS aprovados,",
  "    COUNT(*) FILTER (WHERE vendido)::int AS vendidos,",
  "    ROUND(100.0 * COUNT(*) FILTER (WHERE respondeu) / NULLIF(COUNT(*), 0), 1) AS taxa_resposta,",
  "    ROUND(100.0 * COUNT(*) FILTER (WHERE gerou_ficha) / NULLIF(COUNT(*), 0), 1) AS taxa_ficha,",
  "    ROUND(100.0 * COUNT(*) FILTER (WHERE aprovado) / NULLIF(COUNT(*), 0), 1) AS taxa_aprovacao,",
  "    ROUND(100.0 * COUNT(*) FILTER (WHERE vendido) / NULLIF(COUNT(*), 0), 1) AS taxa_venda",
  "  FROM base",
  "),",
  "qualification AS (",
  "  SELECT COUNT(*)::int AS avaliados,",
  "    ROUND(AVG(qualidade), 1) AS media,",
  "    COUNT(*) FILTER (WHERE qualidade >= 75)::int AS completos,",
  "    COUNT(*) FILTER (WHERE qualidade >= 50 AND qualidade < 75)::int AS parciais,",
  "    COUNT(*) FILTER (WHERE qualidade < 50)::int AS incompletos",
  "  FROM base",
  "),",
  "triage_summary AS (",
  "  SELECT COUNT(*)::int AS entradas,",
  "    COUNT(*) FILTER (WHERE LOWER(COALESCE(t.status, '')) = 'aguardando')::int AS aguardando,",
  "    COUNT(*) FILTER (WHERE t.lead_id IS NULL AND LOWER(COALESCE(t.status, '')) NOT IN ('descartado', 'cancelado'))::int AS nao_convertidos",
  "  FROM public.triagem t",
  "  WHERE t.empresa_id = $1 AND t.created_at::date BETWEEN $4::date AND $5::date",
  "    AND ($3::integer IS NULL OR t.vendedor_id = $3::integer)",
  "),",
  "days AS (",
  "  SELECT d::date AS dia FROM generate_series($4::date, $5::date, INTERVAL '1 day') d",
  "),",
  "daily AS (",
  "  SELECT days.dia, COUNT(b.id)::int AS leads,",
  "    COUNT(b.id) FILTER (WHERE b.respondeu)::int AS respondidos,",
  "    COUNT(b.id) FILTER (WHERE b.vendido)::int AS vendidos",
  "  FROM days LEFT JOIN base b ON b.dia = days.dia",
  "  GROUP BY days.dia ORDER BY days.dia",
  "),",
  "origins AS (",
  "  SELECT b.origem, COUNT(*)::int AS leads,",
  "    COUNT(*) FILTER (WHERE b.respondeu)::int AS respondidos,",
  "    COUNT(*) FILTER (WHERE b.gerou_ficha)::int AS fichas,",
  "    COUNT(*) FILTER (WHERE b.vendido)::int AS vendidos,",
  "    ROUND(AVG(b.qualidade), 1) AS completude_media,",
  "    ROUND(100.0 * COUNT(*) FILTER (WHERE b.vendido) / NULLIF(COUNT(*), 0), 1) AS conversao",
  "  FROM base b",
  "  GROUP BY b.origem ORDER BY leads DESC LIMIT 12",
  "),",
  "performance AS (",
  "  SELECT v.id, v.nome, COALESCE(v.loja, 'Sem loja') AS loja,",
  "    COUNT(b.id)::int AS leads,",
  "    COUNT(b.id) FILTER (WHERE b.respondeu)::int AS respondidos,",
  "    COUNT(b.id) FILTER (WHERE b.gerou_ficha)::int AS fichas,",
  "    COUNT(b.id) FILTER (WHERE b.aprovado)::int AS aprovados,",
  "    COUNT(b.id) FILTER (WHERE b.vendido)::int AS vendidos,",
  "    ROUND(100.0 * COUNT(b.id) FILTER (WHERE b.respondeu) / NULLIF(COUNT(b.id), 0), 1) AS taxa_resposta,",
  "    ROUND(100.0 * COUNT(b.id) FILTER (WHERE b.vendido) / NULLIF(COUNT(b.id), 0), 1) AS conversao",
  "  FROM public.vendedores v",
  "  LEFT JOIN base b ON b.vendedor_id = v.id",
  "  WHERE v.empresa_id = $1 AND ($3::integer IS NULL OR v.id = $3::integer)",
  "  GROUP BY v.id, v.nome, v.loja ORDER BY leads DESC, v.nome LIMIT 100",
  "),",
  "cash AS (",
  "  SELECT COUNT(*)::int AS movimentos,",
  "    COALESCE(SUM(valor) FILTER (WHERE tipo = 'entrada'), 0)::numeric AS entradas,",
  "    COALESCE(SUM(valor) FILTER (WHERE tipo = 'saida'), 0)::numeric AS saidas",
  "  FROM public.manu_movimentos_caixa",
  "  WHERE $6::boolean AND empresa_id = $1 AND status = 'confirmado'",
  "    AND data_movimento BETWEEN $4::date AND $5::date",
  "),",
  "cash_daily AS (",
  "  SELECT days.dia,",
  "    COALESCE(SUM(m.valor) FILTER (WHERE m.tipo = 'entrada'), 0)::numeric AS entradas,",
  "    COALESCE(SUM(m.valor) FILTER (WHERE m.tipo = 'saida'), 0)::numeric AS saidas",
  "  FROM days LEFT JOIN public.manu_movimentos_caixa m",
  "    ON $6::boolean AND m.empresa_id = $1 AND m.status = 'confirmado' AND m.data_movimento = days.dia",
  "  GROUP BY days.dia ORDER BY days.dia",
  "),",
  "invoices AS (",
  "  SELECT COUNT(*)::int AS documentos,",
  "    COALESCE(SUM(COALESCE(entrada_total, 0)), 0)::numeric AS valor_documentado",
  "  FROM public.faturamentos",
  "  WHERE $6::boolean AND empresa_id = $1",
  "    AND LOWER(COALESCE(status, '')) NOT IN ('cancelado', 'excluido', 'excluído')",
  "    AND created_at::date BETWEEN $4::date AND $5::date",
  "),",
  "payments AS (",
  "  SELECT parcela_id, SUM(valor)::numeric AS recebido",
  "  FROM public.manu_fin_pagamentos_parcela",
  "  WHERE $6::boolean AND empresa_id = $1 AND estornado_em IS NULL",
  "  GROUP BY parcela_id",
  "),",
  "payments_venda AS (",
  "  SELECT promessa_id, SUM(valor)::numeric AS recebido",
  "  FROM public.manu_fin_pagamentos_venda",
  "  WHERE $6::boolean AND empresa_id = $1 AND estornado_em IS NULL AND promessa_id IS NOT NULL",
  "  GROUP BY promessa_id",
  "),",
  "calendar_base AS MATERIALIZED (",
  "  SELECT a.tipo, a.descricao, a.loja, p.vencimento, p.valor,",
  "    COALESCE(pay.recebido, 0)::numeric AS recebido,",
  "    CASE WHEN p.valor IS NULL THEN NULL",
  "      WHEN LOWER(COALESCE(p.status, '')) = 'pago' THEN 0",
  "      ELSE GREATEST(p.valor - COALESCE(p.desconto, 0) - COALESCE(pay.recebido, 0), 0)::numeric END AS saldo",
  "  FROM public.manu_fin_parcelas p",
  "  JOIN public.manu_fin_agendamentos a ON a.id = p.agendamento_id AND a.empresa_id = p.empresa_id",
  "  LEFT JOIN payments pay ON pay.parcela_id = p.id",
  "  WHERE $6::boolean AND p.empresa_id = $1 AND a.empresa_id = $1",
  "    AND (a.ativo = TRUE OR p.status IN ('pago', 'parcial'))",
  "    AND LOWER(COALESCE(p.status, '')) <> 'cancelado'",
  "  UNION ALL",
  "  SELECT 'entrada'::varchar AS tipo,",
  "    COALESCE(NULLIF(p.observacao, ''), 'Recebimento de venda #' || p.lead_id::text || ' (' || p.componente || ')')::text AS descricao,",
  "    f.loja, p.vencimento, p.valor::numeric, COALESCE(pv.recebido, 0)::numeric AS recebido,",
  "    CASE WHEN p.valor IS NULL THEN NULL ELSE GREATEST(p.valor - COALESCE(pv.recebido, 0), 0)::numeric END AS saldo",
  "  FROM public.manu_fin_venda_promessas p",
  "  JOIN public.faturamentos f ON f.id = p.faturamento_id AND f.empresa_id = p.empresa_id",
  "  LEFT JOIN payments_venda pv ON pv.promessa_id = p.id",
  "  WHERE $6::boolean AND p.empresa_id = $1",
  "    AND (COALESCE(p.ativo, FALSE) OR (p.valor IS NOT NULL AND COALESCE(pv.recebido, 0) >= p.valor))",
  "),",
  "calendar_summary AS (",
  "  SELECT",
  "    COALESCE(SUM(saldo) FILTER (WHERE tipo = 'entrada' AND saldo > 0), 0)::numeric AS a_receber,",
  "    COALESCE(SUM(saldo) FILTER (WHERE tipo = 'saida' AND saldo > 0), 0)::numeric AS a_pagar,",
  "    COALESCE(SUM(saldo) FILTER (WHERE tipo = 'entrada' AND saldo > 0 AND vencimento < timezone('America/Sao_Paulo', now())::date), 0)::numeric AS receber_vencido,",
  "    COALESCE(SUM(saldo) FILTER (WHERE tipo = 'saida' AND saldo > 0 AND vencimento < timezone('America/Sao_Paulo', now())::date), 0)::numeric AS pagar_vencido,",
  "    COALESCE(SUM(saldo) FILTER (WHERE saldo > 0 AND vencimento BETWEEN timezone('America/Sao_Paulo', now())::date",
  "      AND timezone('America/Sao_Paulo', now())::date + 7), 0)::numeric AS vencendo_7_dias,",
  "    COUNT(*) FILTER (WHERE saldo = 0 AND valor IS NOT NULL)::int AS parcelas_quitadas,",
  "    COUNT(*) FILTER (WHERE recebido > 0 AND saldo > 0)::int AS parcelas_parciais,",
  "    COUNT(*) FILTER (WHERE saldo IS NULL)::int AS valores_nao_informados",
  "  FROM calendar_base",
  "),",
  "calendar_items AS (",
  "  SELECT COALESCE(jsonb_agg(jsonb_build_object(",
  "    'tipo', tipo, 'descricao', descricao, 'loja', loja, 'vencimento', vencimento,",
  "    'recebido', recebido, 'saldo', saldo",
  "  ) ORDER BY vencimento ASC) FILTER (WHERE saldo > 0), '[]'::jsonb) AS itens",
  "  FROM (SELECT * FROM calendar_base WHERE saldo > 0 ORDER BY vencimento ASC LIMIT 12) x",
  "),",
  "tax AS (",
  "  SELECT COUNT(*)::int AS simulacoes,",
  "    COALESCE(SUM(estimado_centavos), 0)::numeric / 100 AS tributo_estimado,",
  "    COALESCE(SUM(margem_centavos), 0)::numeric / 100 AS margem_estimada",
  "  FROM public.aurox_fiscal_simulacoes",
  "  WHERE $7::boolean AND empresa_id = $1 AND excluido_em IS NULL",
  "    AND criado_em >= $4::date AND criado_em < ($5::date + INTERVAL '1 day')",
  "),",
  "tax_by_regime AS (",
  "  SELECT regime, COUNT(*)::int AS simulacoes,",
  "    (COALESCE(SUM(estimado_centavos), 0)::numeric / 100) AS tributo_estimado",
  "  FROM public.aurox_fiscal_simulacoes",
  "  WHERE $7::boolean AND empresa_id = $1 AND excluido_em IS NULL",
  "    AND criado_em >= $4::date AND criado_em < ($5::date + INTERVAL '1 day')",
  "  GROUP BY regime ORDER BY simulacoes DESC LIMIT 10",
  ")",
  "SELECT jsonb_build_object(",
  "  'empresa', (SELECT jsonb_build_object('id', id, 'nome', nome, 'telefone', telefone,",
  "    'lojas_ativas', lojas_ativas, 'usuarios_ativos', usuarios_ativos) FROM company),",
  "  'visualizador', jsonb_build_object('nome', $8::text, 'cargo', $9::text, 'loja', $10::text),",
  "  'periodo', jsonb_build_object('inicio', $4::date, 'fim', $5::date, 'tipo', 'semana fechada'),",
  "  'leads', (SELECT to_jsonb(s) || jsonb_build_object(",
  "    'evolucao', COALESCE((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.dia) FROM daily d), '[]'::jsonb),",
  "    'origens', COALESCE((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.leads DESC) FROM origins o), '[]'::jsonb),",
  "    'triagem', (SELECT to_jsonb(t) FROM triage_summary t)",
  "  ) FROM lead_summary s),",
  "  'qualificacao', (SELECT to_jsonb(q) FROM qualification q),",
  "  'desempenho', COALESCE((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.leads DESC, p.nome) FROM performance p), '[]'::jsonb),",
  "  'financeiro', CASE WHEN $6::boolean THEN (",
  "    SELECT jsonb_build_object('movimentos', c.movimentos, 'entradas', c.entradas, 'saidas', c.saidas,",
  "      'saldo', c.entradas - c.saidas, 'documentos', i.documentos,",
  "      'valor_documentado', i.valor_documentado,",
  "      'evolucao', COALESCE((SELECT jsonb_agg(to_jsonb(cd) ORDER BY cd.dia) FROM cash_daily cd), '[]'::jsonb)",
  "    ) FROM cash c CROSS JOIN invoices i",
  "  ) ELSE NULL END,",
  "  'calendario', CASE WHEN $6::boolean THEN (",
  "    SELECT to_jsonb(cs) || jsonb_build_object('itens', ci.itens)",
  "    FROM calendar_summary cs CROSS JOIN calendar_items ci",
  "  ) ELSE NULL END,",
  "  'fiscal', CASE WHEN $7::boolean THEN (",
  "    SELECT to_jsonb(t) || jsonb_build_object(",
  "      'por_regime', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.simulacoes DESC) FROM tax_by_regime r), '[]'::jsonb)",
  "    ) FROM tax t",
  "  ) ELSE NULL END,",
  "  'modulos', jsonb_build_object('financeiro', $6::boolean, 'fiscal', $7::boolean)",
  ") AS dados",
].join('\n');

export async function GET(req: NextRequest) {
  const scope = await authorize(req);
  if (scope instanceof NextResponse) return scope;
  try {
    const period = previousCompleteWeek();
    const modules = await modulesFor(scope);
    const [company, result] = await Promise.all([
      queryOne(
        'SELECT e.id, e.nome, e.telefone, ' +
        '(SELECT COUNT(*)::int FROM public.lojas l WHERE l.empresa_id = e.id AND COALESCE(l.ativo, TRUE)) AS lojas_ativas, ' +
        '(SELECT COUNT(*)::int FROM public.usuarios u WHERE u.empresa_id = e.id AND COALESCE(u.ativo, TRUE) ' +
        "AND LOWER(COALESCE(u.status, 'ativo')) = 'ativo') AS usuarios_ativos " +
        'FROM public.empresas e WHERE e.id = $1',
        [scope.empresaId],
      ),
      query(
        'SELECT id, semana_inicio, semana_fim, prazo_emissao_ate, criado_em, dados ' +
        'FROM public.aurox_relatorios_semanais ' +
        'WHERE empresa_id = $1 AND escopo_tipo = $2 AND escopo_id = $3 ' +
        'ORDER BY semana_inicio DESC, criado_em DESC, id DESC LIMIT 12',
        [scope.empresaId, scope.escopoTipo, scope.escopoId],
      ),
    ]);
    const history = result.rows;
    const currentReleased = history.some((item: any) => String(item.semana_inicio).slice(0, 10) === period.inicio);
    return json({
      empresa: company,
      historico: history,
      relatorio: history[0] || null,
      periodoDisponivel: period,
      jaLiberado: currentReleased,
      podeGerar: scope.actor.tipo === 'superadmin' || (period.janelaAberta && !currentReleased),
      modulos: modules,
      visualizador: {
        nome: scope.actor.nome || scope.actor.login,
        cargo: scope.actor.tipo,
        loja: scope.actor.loja || null,
      },
    });
  } catch (error) {
    console.error('[relatorios GET]', error instanceof Error ? error.message : 'erro');
    return json({ error: 'Não foi possível consultar os relatórios.' }, 503);
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const scope = await authorize(req, body?.empresa_id);
  if (scope instanceof NextResponse) return scope;
  const period = previousCompleteWeek();
  const superadmin = String(scope.actor.tipo).toLowerCase() === 'superadmin';
  if (!superadmin && !period.janelaAberta) {
    return json({
      error: 'O prazo de emissão desta semana terminou.',
      prazoEmissao: period.prazoEmissao,
      proximaSemanaInicio: period.proximaSemanaInicio,
    }, 409);
  }

  const modules = await modulesFor(scope);
  const vendedorId = scope.escopoTipo === 'vendedor' ? scope.escopoId : null;
  const lockKey = [
    String(scope.empresaId),
    scope.escopoTipo,
    String(scope.escopoId),
    period.inicio,
  ].join(':');

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    if (!superadmin) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      const existing = await client.query(
        'SELECT id, semana_inicio, semana_fim, prazo_emissao_ate, criado_em, dados ' +
        'FROM public.aurox_relatorios_semanais ' +
        'WHERE empresa_id = $1 AND escopo_tipo = $2 AND escopo_id = $3 AND semana_inicio = $4::date ' +
        'ORDER BY criado_em DESC, id DESC LIMIT 1',
        [scope.empresaId, scope.escopoTipo, scope.escopoId, period.inicio],
      );
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return json({ relatorio: existing.rows[0], jaLiberado: true, criadoAgora: false, modulos: modules });
      }
    }

    const generated = await client.query(REPORT_SQL, [
      scope.empresaId,
      scope.escopoTipo,
      vendedorId,
      period.inicio,
      period.fim,
      modules.financeiro,
      modules.fiscal,
      scope.actor.nome || scope.actor.login,
      scope.actor.tipo,
      scope.actor.loja || null,
    ]);
    const dados = generated.rows[0]?.dados;
    if (!dados) throw new Error('RELATORIO_VAZIO');

    const inserted = await client.query(
      'INSERT INTO public.aurox_relatorios_semanais ' +
      '(empresa_id, escopo_tipo, escopo_id, semana_inicio, semana_fim, prazo_emissao_ate, dados, criado_por) ' +
      'VALUES ($1, $2, $3, $4::date, $5::date, $6::date, $7::jsonb, $8) ' +
      'RETURNING id, semana_inicio, semana_fim, prazo_emissao_ate, criado_em, dados',
      [
        scope.empresaId, scope.escopoTipo, scope.escopoId, period.inicio, period.fim,
        period.prazoEmissao, JSON.stringify(dados), scope.actor.id,
      ],
    );

    const report = inserted.rows[0];
    if (!report) throw new Error('RELATORIO_NAO_SALVO');

    await client.query('COMMIT');
    return json({ relatorio: report, jaLiberado: false, criadoAgora: true, ilimitado: superadmin, modulos: modules }, 201);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[relatorios POST]', error instanceof Error ? error.message : 'erro');
    return json({ error: 'Não foi possível emitir o relatório. Nenhum dado foi alterado.' }, 503);
  } finally {
    client.release();
  }
}
