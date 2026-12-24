import { NextRequest, NextResponse } from 'next/server';
import { gestorIntegracoes, escopoEmpresa } from '@/lib/integracoes/auth';
import { query, queryOne } from '@/lib/db';
import { randomUUID } from 'node:crypto';
import { gerarToken, hashToken, urlWebhook } from '@/lib/integracoes/helpers';
import { encryptMetaToken } from '@/lib/integracoes/meta-token-crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Recebe `code` do Embedded Signup, troca por token (app secret só no servidor),
 * grava conexão isolada por empresa_id.
 */
export async function POST(req: NextRequest) {
  const actor = await gestorIntegracoes(req);
  if (!actor) return NextResponse.json({ error: 'sem permissão' }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  const empresaId = escopoEmpresa(actor, body.empresa_id ?? actor.empresa_id);
  if (!empresaId) return NextResponse.json({ error: 'empresa obrigatória' }, { status: 400 });

  const code = String(body.code || '').trim();
  if (!code) return NextResponse.json({ error: 'code ausente' }, { status: 400 });

  // Os dois fluxos Meta devem pertencer ao mesmo aplicativo AuroxTech.
  // O segredo nunca é lido do navegador nem de variáveis de outro aplicativo.
  const appId = String(process.env.META_APP_ID || '').trim();
  const browserAppId = String(process.env.NEXT_PUBLIC_META_APP_ID || '').trim();
  const appSecret = String(process.env.META_APP_SECRET || '').trim();
  if (!appId || !appSecret) {
    return NextResponse.json(
      {
        error: 'meta_secret',
        message: 'Configure META_APP_ID e META_APP_SECRET do aplicativo AuroxTech no ambiente Production.',
      },
      { status: 503 },
    );
  }
  if (!browserAppId || browserAppId !== appId) {
    return NextResponse.json(
      {
        error: 'meta_app_id_divergente',
        message: 'O App ID público do Embedded Signup precisa ser igual ao META_APP_ID usado pelo servidor. Atualize NEXT_PUBLIC_META_APP_ID e faça um novo deploy.',
      },
      { status: 503 },
    );
  }

  // Troca code → token (Embedded Signup)
  let accessToken = '';
  try {
    const tokenUrl =
      `https://graph.facebook.com/v27.0/oauth/access_token` +
      `?client_id=${encodeURIComponent(appId)}` +
      `&client_secret=${encodeURIComponent(appSecret)}` +
      `&code=${encodeURIComponent(code)}`;
    const tr = await fetch(tokenUrl);
    const tj = await tr.json();
    if (tj.error) {
      return NextResponse.json(
        {
          error: 'token_exchange',
          message: tj.error?.message || 'Falha ao trocar code por token',
        },
        { status: 400 },
      );
    }
    accessToken = tj.access_token || '';
  } catch (e) {
    console.error('embedded exchange', e);
    return NextResponse.json({ error: 'token_exchange', message: 'Erro de rede na Graph API' }, { status: 502 });
  }

  if (!accessToken) {
    return NextResponse.json({ error: 'token_vazio', message: 'Meta não retornou access_token' }, { status: 400 });
  }

  let phoneNumberId = String(body.phone_number_id || '').trim();
  const messagingAccountIds = Array.isArray(body.messaging_account_ids)
    ? body.messaging_account_ids.map((id: unknown) => String(id)).filter((id: string) => /^\\d{5,30}$/.test(id))
    : [];
  let wabaId = String(body.waba_id || messagingAccountIds[0] || '').trim();
  const businessId = String(body.business_id || '').trim();

  // O Embedded Signup v5 retorna messaging_account_ids no lugar do campo waba_id.
  // Se o evento não trouxe o ID do número, tenta resolver pelos IDs de conta recebidos.
  if (!phoneNumberId) {
    for (const accountId of Array.from(new Set([wabaId, ...messagingAccountIds].filter(Boolean)))) {
      try {
        const pr = await fetch(
          `https://graph.facebook.com/v27.0/${encodeURIComponent(accountId)}/phone_numbers?access_token=${encodeURIComponent(accessToken)}`,
        );
        const pj = await pr.json();
        if (pr.ok && !pj.error && pj?.data?.[0]?.id) {
          phoneNumberId = String(pj.data[0].id);
          wabaId = accountId;
          break;
        }
      } catch {
        /* tenta o próximo ID da sessão */
      }
    }
  }

  if (!phoneNumberId) {
    return NextResponse.json({ error: 'A Meta não confirmou o ID do número. A conexão não foi ativada.' }, { status: 422 });
  }
  const { rows: outrasEmpresas } = await query<{ empresa_id: number }>(
    `SELECT DISTINCT empresa_id FROM public.manu_conexoes_oauth
     WHERE provedor='whatsapp_cloud' AND status='conectado'
       AND (external_id=$1 OR meta->>'phone_number_id'=$1)`, [phoneNumberId],
  );
  if (outrasEmpresas.some((x) => Number(x.empresa_id) !== empresaId)) {
    return NextResponse.json({ error: 'Este WhatsApp já está conectado a outra empresa.' }, { status: 409 });
  }

  const integId = randomUUID();
  const hookToken = gerarToken();
  let webhook_url = '';
  try {
    webhook_url = urlWebhook(integId, hookToken);
  } catch {
    const base = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
    if (base) {
      webhook_url = `${base.replace(/\/$/, '')}/functions/v1/manu-webhook/${integId}/${hookToken}`;
    }
  }

  const verify =
    process.env.WHATSAPP_VERIFY_TOKEN || process.env.META_VERIFY_TOKEN || 'aurox-meta-verify';

  try {
    await queryOne(
      `INSERT INTO public.manu_integracoes (id, empresa_id, nome, plataforma, token_hash, mapeamento, criado_por)
       VALUES ($1,$2,$3,'whatsapp',$4,$5::jsonb,$6) RETURNING id`,
      [
        integId,
        empresaId,
        'WhatsApp Embedded Signup',
        hashToken(hookToken),
        JSON.stringify({
          nome: 'name',
          telefone: 'phone',
          email: 'email',
          interesse: 'interest',
          mensagem: 'message',
          id_externo: 'externalId',
        }),
        actor.id,
      ],
    );
  } catch (e) {
    console.error('integracoes embed', e);
  }

  // upsert conexão
  const existing = await queryOne<{ id: string }>(
    `SELECT id FROM public.manu_conexoes_oauth
      WHERE empresa_id=$1 AND provedor='whatsapp_cloud' AND external_id=$2 LIMIT 1`,
    [empresaId, phoneNumberId],
  );

  let encryptedAccessToken = '';
  try {
    encryptedAccessToken = encryptMetaToken(accessToken);
  } catch (error) {
    console.error('[Meta WhatsApp] falha ao criptografar token', error instanceof Error ? error.message : 'erro');
    return NextResponse.json(
      { error: 'token_encryption', message: 'Configure META_TOKEN_ENCRYPTION_KEY (chave AES de 32 bytes em hexadecimal) na Vercel antes de conectar.' },
      { status: 503 },
    );
  }

  const meta = {
    provider: 'embedded_signup_v5',
    signup_event: String(body.signup_event || 'FINISH'),
    waba_id: wabaId || null,
    messaging_account_ids: messagingAccountIds,
    business_id: businessId || null,
    phone_number_id: phoneNumberId,
    webhook_url,
    verify_token: verify,
    code_version: 'v5',
  };

  let rowId = existing?.id;
  try {
    if (existing) {
      await query(
        `UPDATE public.manu_conexoes_oauth SET
           status='conectado', access_token_enc=$2, meta=$3::jsonb,
           label='WhatsApp (Embedded Signup)', integracao_id=$4, atualizado_em=now()
         WHERE id=$1`,
        [existing.id, encryptedAccessToken, JSON.stringify(meta), integId],
      );
    } else {
      const row = await queryOne<{ id: string }>(
        `INSERT INTO public.manu_conexoes_oauth
          (empresa_id, provedor, status, label, external_id, access_token_enc, meta, integracao_id, criado_por)
         VALUES ($1,'whatsapp_cloud','conectado','WhatsApp (Embedded Signup)',$2,$3,$4::jsonb,$5,$6)
         RETURNING id`,
        [empresaId, phoneNumberId, encryptedAccessToken, JSON.stringify(meta), integId, actor.id],
      );
      rowId = row?.id;
    }
  } catch (e: any) {
    console.error('oauth embed', e);
    return NextResponse.json(
      {
        error: 'db',
        message: 'Rode SQL_MANU_OAUTH.sql no Supabase.',
        detail: String(e?.message || e).slice(0, 120),
      },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    id: rowId,
    status: 'conectado',
    phone_number_id: phoneNumberId,
    waba_id: wabaId || null,
    webhook_url,
    verify_token: verify,
    message:
      'WhatsApp conectado via Embedded Signup. Configure o webhook na Meta (URL + verify token) se ainda não estiver no app.',
  });
}
