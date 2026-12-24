import { NextRequest, NextResponse } from 'next/server';
import { query, queryOne } from '@/lib/db';
import { createHmac, createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { encryptMetaToken } from '@/lib/integracoes/meta-token-crypto';
import { gerarToken, hashToken, urlWebhook } from '@/lib/integracoes/helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function appBase() {
  const appUrl =
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : '') ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '') ||
    'https://www.auroxtech.com.br';
  const base = appUrl.replace(/\/$/, '');
  return base.startsWith('http') ? base : `https://${base}`;
}

export async function GET(req: NextRequest) {
  const base = appBase();
  const fail = (msg: string) =>
    NextResponse.redirect(`${base}/integracoes?oauth_error=${encodeURIComponent(msg.slice(0, 180))}`);

  try {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const stateRaw = url.searchParams.get('state');
    const err = url.searchParams.get('error');
    const errDesc = url.searchParams.get('error_description');
    const errReason = url.searchParams.get('error_reason');
    if (err) return fail(`${err}${errReason ? ':' + errReason : ''}${errDesc ? ':' + errDesc : ''}`);
    if (!code || !stateRaw) {
      // Meta às vezes redireciona sem code quando escopo inválido / cancel / redirect errado
      const all = Object.fromEntries(url.searchParams.entries());
      console.error('meta callback sem code', all);
      return fail('codigo_ausente:cancele_ou_redirect_uri_ou_escopo');
    }

    const appId = String(process.env.META_APP_ID || '').trim();
    const appSecret = String(process.env.META_APP_SECRET || '').trim();
    if (!appId || !appSecret) return fail('oauth_nao_configurado');

    const [payloadB64, sig] = stateRaw.split('.');
    if (!payloadB64 || !sig) return fail('state_invalido');
    let statePayload = '';
    try {
      statePayload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    } catch {
      return fail('state_decode');
    }
    const expect = createHmac('sha256', appSecret).update(statePayload).digest('hex').slice(0, 16);
    const sigA = Buffer.from(expect, 'hex');
    const sigB = /^[0-9a-f]{16}$/i.test(sig) ? Buffer.from(sig, 'hex') : Buffer.alloc(0);
    if (sigA.length !== sigB.length || !timingSafeEqual(sigA, sigB)) return fail('state_assinatura');

    let st: { e: number; u: number; t: number; n: string };
    try {
      st = JSON.parse(statePayload);
    } catch {
      return fail('state_json');
    }
    if (!Number.isSafeInteger(Number(st.e)) || !Number.isSafeInteger(Number(st.u)) ||
        !/^[0-9a-f]{48}$/.test(String(st.n || '')) ||
        Date.now() - Number(st.t || 0) > 15 * 60 * 1000 || Number(st.t) > Date.now() + 60_000) return fail('state_invalido_ou_expirado');

    // Consome state UMA VEZ, valida ator ativo e empresa autorizada no PostgreSQL.
    const nonceHash = createHash('sha256').update(st.n).digest('hex');
    const validState = await queryOne<{ nonce_hash: string }>(
      `UPDATE public.aurox_meta_oauth_states s SET consumed_at=now()
       WHERE s.nonce_hash=$1 AND s.empresa_id=$2 AND s.usuario_id=$3
         AND s.consumed_at IS NULL AND s.expires_at>now()
         AND EXISTS (SELECT 1 FROM public.usuarios u
             LEFT JOIN public.empresas e ON e.id=s.empresa_id
             WHERE u.id=s.usuario_id AND u.ativo IS TRUE
               AND LOWER(COALESCE(u.status,'ativo'))='ativo'
               AND LOWER(TRIM(u.tipo)) IN ('admin','marketing','superadmin')
               AND e.id IS NOT NULL AND e.ativo IS TRUE
               AND (LOWER(TRIM(u.tipo))='superadmin' OR u.empresa_id=s.empresa_id))
       RETURNING s.nonce_hash`, [nonceHash, st.e, st.u],
    );
    if (!validState) return fail('state_ja_usado_ou_sem_permissao');

    const redirectUri = `${base}/api/integracoes/oauth/meta/callback`;
    const tokenRes = await fetch(
      'https://graph.facebook.com/v27.0/oauth/access_token?client_id=' +
        encodeURIComponent(appId) +
        '&redirect_uri=' +
        encodeURIComponent(redirectUri) +
        '&client_secret=' +
        encodeURIComponent(appSecret) +
        '&code=' +
        encodeURIComponent(code),
    );
    const tokenJson = await tokenRes.json();
    if (!tokenJson.access_token) {
      return fail('token_falhou:' + (tokenJson.error?.message || tokenJson.error_message || tokenRes.status));
    }

    const ll = await fetch(
      'https://graph.facebook.com/v27.0/oauth/access_token?grant_type=fb_exchange_token' +
        '&client_id=' +
        encodeURIComponent(appId) +
        '&client_secret=' +
        encodeURIComponent(appSecret) +
        '&fb_exchange_token=' +
        encodeURIComponent(tokenJson.access_token),
    );
    const llJson = await ll.json();
    const userToken = llJson.access_token || tokenJson.access_token;

    const pagesRes = await fetch(
      'https://graph.facebook.com/v27.0/me/accounts?fields=id,name,access_token,tasks&access_token=' +
        encodeURIComponent(userToken),
    );
    const pagesJson = await pagesRes.json();

    // Não mascarar erros Graph API como se o usuário não tivesse nenhuma Página.
    if (!pagesRes.ok || pagesJson.error) {
      const graphError = pagesJson.error || {};
      const diagnostic = [
        'meta_pages_api',
        `http_${pagesRes.status}`,
        graphError.code ? `code_${graphError.code}` : '',
        graphError.error_subcode ? `subcode_${graphError.error_subcode}` : '',
        graphError.type ? `type_${String(graphError.type).replace(/[^a-zA-Z0-9_]/g, '')}` : '',
        graphError.message ? String(graphError.message).replace(/[\r\n]/g, ' ').slice(0, 95) : '',
      ].filter(Boolean).join(':');
      console.error('Meta /me/accounts falhou', {
        httpStatus: pagesRes.status,
        code: graphError.code || null,
        subcode: graphError.error_subcode || null,
        type: graphError.type || null,
        message: graphError.message || null,
      });
      return fail(diagnostic);
    }

    let pages: any[] = Array.isArray(pagesJson.data) ? pagesJson.data : [];

    // Facebook Login for Business pode devolver as Páginas selecionadas em
    // granular_scopes.target_ids mesmo quando /me/accounts vem vazio (ex.: ativos
    // vinculados a um Business Portfolio). Tenta resolver somente os IDs que a
    // própria Meta concedeu para pages_show_list, sem adivinhar nem escolher ativos.
    if (!pages.length) {
      let scopes: string[] = [];
      let pageTargetIds: string[] = [];
      let debugTokenError = '';

      try {
        const debugRes = await fetch(
          'https://graph.facebook.com/v27.0/debug_token?input_token=' +
            encodeURIComponent(userToken) +
            '&access_token=' + encodeURIComponent(appId + '|' + appSecret),
        );
        const debugJson = await debugRes.json();
        if (!debugRes.ok || debugJson.error) {
          debugTokenError = String(debugJson.error?.code || debugRes.status);
        } else if (debugJson.data?.app_id && String(debugJson.data.app_id) !== appId) {
          debugTokenError = 'app_id_divergente';
        } else {
          const tokenInfo = debugJson.data || {};
          scopes = Array.isArray(tokenInfo.scopes) ? tokenInfo.scopes : [];
          const granular = Array.isArray(tokenInfo.granular_scopes) ? tokenInfo.granular_scopes : [];
          pageTargetIds = Array.from(new Set(
            granular
              .filter((item: any) => item?.scope === 'pages_show_list' && Array.isArray(item.target_ids))
              .flatMap((item: any) => item.target_ids.map((id: unknown) => String(id)))
              .filter((id: string) => /^\d{5,30}$/.test(id)),
          ));

          for (const targetId of pageTargetIds.slice(0, 20)) {
            try {
              const pageRes = await fetch(
                'https://graph.facebook.com/v27.0/' + encodeURIComponent(targetId) +
                  '?fields=id,name,access_token,tasks&access_token=' + encodeURIComponent(userToken),
              );
              const pageJson = await pageRes.json();
              if (pageRes.ok && !pageJson.error && pageJson.id && pageJson.access_token) {
                pages.push(pageJson);
              } else {
                console.warn('[Meta OAuth] Página selecionada não pôde ser resolvida', {
                  httpStatus: pageRes.status,
                  code: pageJson.error?.code || null,
                });
              }
            } catch (pageError) {
              console.warn('[Meta OAuth] Falha ao consultar Página selecionada', String(pageError).slice(0, 120));
            }
          }
        }
      } catch (debugError) {
        debugTokenError = 'consulta_falhou';
        console.warn('[Meta OAuth] debug_token indisponível', String(debugError).slice(0, 120));
      }

      if (!pages.length) {
        const hasPagesShowList = scopes.includes('pages_show_list');
        const hasBusinessManagement = scopes.includes('business_management');
        console.error('[Meta OAuth] /me/accounts vazio', {
          pagesShowList: hasPagesShowList,
          businessManagement: hasBusinessManagement,
          pageTargetCount: pageTargetIds.length,
          debugTokenError: debugTokenError || null,
        });
        return fail(
          'nenhuma_pagina:me_accounts_vazio:pages_show_list_' +
          (hasPagesShowList ? 'ok' : 'ausente') +
          ':business_management_' + (hasBusinessManagement ? 'ok' : 'ausente') +
          ':alvos_' + pageTargetIds.length +
          (debugTokenError ? ':debug_' + debugTokenError : ''),
        );
      }
    }

    // Não escolhe silenciosamente a primeira Página quando a conta possui várias.
    if (pages.length !== 1) return fail('multiplas_paginas:selecao_de_pagina_necessaria');
    const page = pages[0];
    if (!page.access_token) return fail('pagina_sem_token');
    const pageToken = encryptMetaToken(page.access_token);
    const pageId = String(page.id);
    const pageName = String(page.name || 'Pagina');

    // A Página pode existir sem uma conta profissional do Instagram vinculada.
    // Consultamos o vínculo real para não exibir Instagram como conectado por suposição.
    let instagramAccountId: string | null = null;
    let instagramUsername: string | null = null;
    try {
      const instagramRes = await fetch(
        `https://graph.facebook.com/v27.0/${encodeURIComponent(pageId)}?fields=instagram_business_account{id,username}&access_token=${encodeURIComponent(page.access_token)}`,
      );
      const instagramJson = await instagramRes.json();
      const account = instagramJson?.instagram_business_account;
      if (instagramRes.ok && account?.id) {
        instagramAccountId = String(account.id);
        instagramUsername = account.username ? String(account.username) : null;
      } else if (instagramJson?.error) {
        console.warn('[Meta OAuth] Instagram profissional não disponível nesta Página', {
          code: instagramJson.error.code || null,
        });
      }
    } catch {
      console.warn('[Meta OAuth] Não foi possível verificar o vínculo do Instagram');
    }
    // A mesma Página não pode alimentar duas empresas do MANU.
    const associacao = await query<{ empresa_id: number }>(
      `SELECT DISTINCT empresa_id FROM public.manu_conexoes_oauth
       WHERE provedor IN ('meta_facebook','meta_instagram') AND status='conectado'
         AND (external_id=$1 OR meta->>'page_id'=$1)`, [pageId],
    );
    if (associacao.rows.some((c) => Number(c.empresa_id) !== Number(st.e))) {
      return fail('pagina_ja_vinculada_a_outra_empresa');
    }


    const token = gerarToken();
    const integId = randomUUID();
    let webhook_url = '';
    try {
      webhook_url = urlWebhook(integId, token);
    } catch {
      webhook_url = '';
    }

    // integracao_id só se a linha existir de verdade (evita FK)
    let integracaoId: string | null = null;
    try {
      await query(
        `INSERT INTO public.manu_integracoes (id, empresa_id, nome, plataforma, token_hash, mapeamento, criado_por)
         VALUES ($1,$2,$3,'facebook',$4,$5::jsonb,$6)`,
        [
          integId,
          st.e,
          'Meta · ' + pageName,
          hashToken(token),
          JSON.stringify({
            nome: 'name',
            telefone: 'phone',
            email: 'email',
            interesse: 'interest',
            mensagem: 'message',
            id_externo: 'externalId',
            page_id: pageId,
          }),
          st.u,
        ],
      );
      integracaoId = integId;
    } catch (e: any) {
      console.error('integracao insert', e?.message);
      integracaoId = null;
    }

    try {
      await query(
        `UPDATE public.manu_conexoes_oauth SET status='revogado', atualizado_em=now()
          WHERE empresa_id=$1 AND provedor IN ('meta_facebook','meta_instagram') AND status='conectado'`,
        [st.e],
      );
    } catch {
      /* ok */
    }

    try {
      const existing = await queryOne<{ id: string }>(
        `SELECT id FROM public.manu_conexoes_oauth
          WHERE empresa_id=$1 AND provedor='meta_facebook' AND external_id=$2 LIMIT 1`,
        [st.e, pageId],
      );
      const meta = JSON.stringify({
        pages: pages.map((p: any) => ({ id: p.id, name: p.name })),
        webhook_url,
        page_id: pageId,
        instagram_account_id: instagramAccountId,
        instagram_username: instagramUsername,
        note: 'Page Access Token',
      });
      if (existing?.id) {
        await query(
          `UPDATE public.manu_conexoes_oauth SET
             status='conectado', access_token_enc=$2, label=$3, meta=$4::jsonb,
             integracao_id=$5, atualizado_em=now()
           WHERE id=$1`,
          [existing.id, pageToken, pageName, meta, integracaoId],
        );
      } else {
        await query(
          `INSERT INTO public.manu_conexoes_oauth
            (empresa_id, provedor, status, label, external_id, access_token_enc, meta, integracao_id, criado_por)
           VALUES ($1,'meta_facebook','conectado',$2,$3,$4,$5::jsonb,$6,$7)`,
          [st.e, pageName, pageId, pageToken, meta, integracaoId, st.u],
        );
      }
    } catch (e: any) {
      console.error('oauth save', e);
      // último recurso: sem integracao_id
      try {
        await query(
          `INSERT INTO public.manu_conexoes_oauth
            (empresa_id, provedor, status, label, external_id, access_token_enc, meta, criado_por)
           VALUES ($1,'meta_facebook','conectado',$2,$3,$4,$5::jsonb,$6)`,
          [
            st.e,
            pageName,
            pageId,
            pageToken,
            JSON.stringify({ page_id: pageId, instagram_account_id: instagramAccountId, instagram_username: instagramUsername, pages: pages.map((p: any) => ({ id: p.id, name: p.name })) }),
            st.u,
          ],
        );
      } catch (e2: any) {
        return fail('db:' + String(e2?.message || e?.message || e).slice(0, 120));
      }
    }

    
    // Inscreve a Página nos webhooks do app (mensagens → Aurox)
    try {
      const fields = [
        'messages',
        'messaging_postbacks',
        'leadgen',
        'messages',
        'messaging_postbacks',
      ].join(',');
      const subscribed = await fetch(
        `https://graph.facebook.com/v27.0/${pageId}/subscribed_apps?subscribed_fields=${fields}&access_token=${encodeURIComponent(page.access_token)}`,
        { method: 'POST' },
      );
      if (!subscribed.ok) {
        await query(`UPDATE public.manu_conexoes_oauth SET status='erro', meta=COALESCE(meta,'{}'::jsonb)||$2::jsonb WHERE empresa_id=$1 AND provedor='meta_facebook' AND external_id=$3`,
          [st.e, JSON.stringify({ webhook_registered: false, subscribe_status: subscribed.status }), pageId]);
        return fail('login_autorizado_mas_webhook_meta_nao_ativado');
      }
      await query(`UPDATE public.manu_conexoes_oauth SET meta=COALESCE(meta,'{}'::jsonb)||'{"webhook_registered":true}'::jsonb WHERE empresa_id=$1 AND provedor='meta_facebook' AND external_id=$2`, [st.e, pageId]);
    } catch (e) {
      console.error('subscribed_apps', e);
      await query(`UPDATE public.manu_conexoes_oauth SET status='erro', meta=COALESCE(meta,'{}'::jsonb)||'{"webhook_registered":false}'::jsonb WHERE empresa_id=$1 AND provedor='meta_facebook' AND external_id=$2`, [st.e, pageId]).catch(() => {});
      return fail('nao_foi_possivel_ativar_webhook_meta');
    }

    return NextResponse.redirect(base + '/integracoes?oauth=ok&page=' + encodeURIComponent(pageName));
  } catch (e: any) {
    console.error('meta callback', e);
    return fail('erro_interno:' + String(e?.message || e).slice(0, 100));
  }
}
