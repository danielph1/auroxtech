'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {useAuroxModulos} from '@/hooks/use-aurox-modulos';
import { useAuth } from '@/contexts/auth-context';
import { api } from '@/lib/api';
import { toast } from 'sonner';
import {
  Facebook, Store, Shield, ChevronDown, ChevronUp, Copy, RefreshCcw,
} from 'lucide-react';
import { MetaEmbeddedSignup } from '@/components/meta-embedded-signup';

interface Empresa { id: number; nome: string }
interface OauthConn {
  id: string; empresa_id: number; empresa_nome: string; provedor: string;
  status: string; label: string; external_id: string;
  instagram_account_id?: string | null; instagram_username?: string | null;
}

/** Canais B2B: a LOJA autoriza com login/chave dela — token fica só nessa empresa */
const CANAIS_CHAVE = [
  { id: 'napista', label: 'Na Pista', hint: 'Credencial do painel Na Pista da loja.' },
  { id: 'chavesnamao', label: 'Chaves na Mão', hint: 'Token do painel Chaves na Mão.' },
] as const;

export default function IntegracoesPage() {
  const { user, isLoading } = useAuth();
  const {modulos}=useAuroxModulos();
  const temAnuncios=user?.tipo==='superadmin'||modulos.includes('anuncios');
  // WhatsApp oficial da Meta acompanha o CRM.
  const temWhatsApp=user?.tipo==='superadmin'||modulos.includes('crm')||modulos.includes('whatsapp');
  const tipo = String(user?.tipo || '').toLowerCase();
  const autorizado = ['admin', 'marketing', 'superadmin'].includes(tipo);
  const isSuper = tipo === 'superadmin';

  const [oauth, setOauth] = useState<OauthConn[]>([]);
  const [empresas, setEmpresas] = useState<Empresa[]>([]);
  const [empresa, setEmpresa] = useState('');
  const [busy, setBusy] = useState('');
  const [canalAberto, setCanalAberto] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [clientId, setClientId] = useState('');
  const [webhookGerado, setWebhookGerado] = useState('');
  const [avancado, setAvancado] = useState(false);

  const carregar = useCallback(async () => {
    const { data } = await api.get('/integracoes/empresas');
    const lista = Array.isArray(data) ? data : [];
    setEmpresas(lista);
    setEmpresa((atual) => lista.some((e: Empresa) => String(e.id) === atual)
      ? atual : String(lista[0]?.id ?? ''));
  }, []);

  // Não reutiliza conexões de outra empresa enquanto a nova consulta carrega.
  useEffect(() => {
    if (!isLoading && autorizado) carregar().catch(() => toast.error('Falha ao carregar empresas'));
  }, [isLoading, autorizado, carregar]);

  const [carregandoConexoes, setCarregandoConexoes] = useState(false);
  const atualizarConexoes = useCallback(async () => {
    if (!empresa) { setOauth([]); return; }
    setCarregandoConexoes(true);
    try {
      const { data } = await api.get('/integracoes/oauth', { params: { empresa_id: empresa } });
      setOauth(Array.isArray(data) ? data.filter((c: OauthConn) => String(c.empresa_id) === empresa) : []);
    } catch (e: any) {
      setOauth([]);
      toast.error(e?.response?.data?.error || 'Não foi possível consultar as conexões desta empresa');
    } finally { setCarregandoConexoes(false); }
  }, [empresa]);

  useEffect(() => {
    setOauth([]);
    if (empresa) atualizarConexoes();
  }, [empresa, atualizarConexoes]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const p = new URLSearchParams(window.location.search);
    if (p.get('oauth') === 'ok') {
      toast.success(`Conectado: ${p.get('page') || 'canal'}`);
      window.history.replaceState({}, '', '/integracoes');
      atualizarConexoes();
    }
    if (p.get('oauth_error')) {
      toast.error(`OAuth: ${p.get('oauth_error')}`);
      window.history.replaceState({}, '', '/integracoes');
    }
  }, [atualizarConexoes]);

  async function conectarMeta() {
    setBusy('meta');
    try {
      const r = await api.post('/integracoes/oauth/meta/start', {
        empresa_id: Number(empresa) || undefined,
      });
      if (r.data.auth_url) {
        window.location.href = r.data.auth_url;
        return;
      }
      toast.error(r.data.message || 'Meta indisponível');
    } catch (e: any) {
      const d = e?.response?.data;
      toast.error(d?.message || d?.error || 'Meta OAuth indisponível');
    } finally {
      setBusy('');
    }
  }

  async function conectarOlx() {
    if (!empresa) return toast.error('Selecione uma empresa');
    setBusy('olx');
    try {
      const r = await api.post('/integracoes/oauth/olx/start', { empresa_id: Number(empresa) });
      if (r.data?.auth_url) {
        window.location.assign(r.data.auth_url);
        return;
      }
      toast.error(r.data?.message || 'Login OLX indisponivel');
    } catch(e: any) {
      toast.error(e?.response?.data?.message || e?.response?.data?.error || 'Falha ao iniciar login OLX');
    } finally { setBusy(''); }
  }

  async function conectarML() {
    setBusy('ml');
    try {
      const r = await api.post('/integracoes/oauth/mercadolivre/start', {
        empresa_id: Number(empresa) || undefined,
      });
      if (r.data.auth_url) {
        window.location.href = r.data.auth_url;
        return;
      }
      toast.error(r.data.message || 'Mercado Livre indisponível');
    } catch (e: any) {
      toast.error(e?.response?.data?.message || 'Configure ML_APP_ID no servidor Aurox (uma vez)');
    } finally {
      setBusy('');
    }
  }

  async function salvarCredencial(provedor: string) {
    if (!empresa) return toast.error('Selecione a empresa');
    setBusy(provedor);
    try {
      const r = await api.post('/integracoes/oauth/credencial', {
        empresa_id: Number(empresa),
        provedor,
        api_key: apiKey,
        client_id: clientId,
        label: CANAIS_CHAVE.find((c) => c.id === provedor)?.label || provedor,
      });
      setWebhookGerado(r.data.webhook_url || '');
      toast.success(r.data.message || 'Conectado');
      setApiKey('');
      setClientId('');
      setCanalAberto('');
      await atualizarConexoes();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.response?.data?.error || 'Erro');
    } finally {
      setBusy('');
    }
  }

  
  async function desconectar(id: string, label: string) {
    if (!confirm(`Desconectar "${label}"? A loja poderá conectar outra conta depois.`)) return;
    try {
      await api.post('/integracoes/oauth/desconectar', { id });
      toast.success('Canal desconectado');
      await atualizarConexoes();
    } catch (e: any) {
      toast.error(e?.response?.data?.error || 'Falha ao desconectar');
    }
  }

  function statusDe(provedor: string) {
    if (!empresa || carregandoConexoes) return undefined;
    return oauth.find((o) => String(o.empresa_id) === empresa &&
      (o.provedor === provedor ||
        (provedor === 'facebook' && o.provedor === 'meta_facebook') ||
        (provedor === 'whatsapp' && o.provedor === 'whatsapp_cloud'))
      && o.status === 'conectado');
  }

  if (isLoading) return <div className="p-6">Carregando…</div>;
  if (!autorizado) return <div className="p-6 text-muted-foreground">Apenas admin, marketing ou superadmin.</div>;

  const metaFacebookConnection = statusDe('meta_facebook');
  const metaFacebookConnected = Boolean(metaFacebookConnection);
  const instagramConnected = Boolean(metaFacebookConnection?.instagram_account_id);
  const whatsappConnected = Boolean(statusDe('whatsapp_cloud'));
  const metaHook = typeof window !== "undefined" ? `${window.location.origin}/api/webhooks/meta` : "/api/webhooks/meta";
  return (
    <div className="studio-integrations studio-operational aurox-integrations-page">
      <header className="aurox-integrations-hero">
        <div>
          <span className="studio-eyebrow">CENTRAL DE CONEXÕES</span>
          <h1>Integrações</h1>
          <p>Conecte os canais da sua empresa e centralize anúncios, contatos e oportunidades em um só lugar.</p>
        </div>
        <div className="aurox-integrations-security">
          <Shield className="h-4 w-4" />
          <span>Conexões isoladas por empresa</span>
        </div>
      </header>

      {(isSuper || empresas.length > 1) && (
        <section className="aurox-integration-company">
          <div>
            <span className="aurox-integration-kicker">ESCOPO DA CONEXÃO</span>
            <strong>Empresa selecionada</strong>
            <small>As credenciais e os leads ficam vinculados somente a esta empresa.</small>
          </div>
          <label>
            <span className="sr-only">Selecionar empresa</span>
            <select value={empresa} onChange={(e) => { setOauth([]); setEmpresa(e.target.value); }}>
              {empresas.map((e) => <option key={e.id} value={e.id}>{e.nome}</option>)}
            </select>
          </label>
        </section>
      )}

      <section className="aurox-integration-guide">
        <div className="aurox-guide-heading">
          <span className="aurox-integration-kicker">COMO FUNCIONA</span>
          <strong>Uma conexão segura, do início ao lead</strong>
        </div>
        <div className="aurox-guide-steps">
          <div><span>01</span><p>Autorize sua conta na plataforma.</p></div>
          <div><span>02</span><p>Aurox vincula a conexão à empresa selecionada.</p></div>
          <div><span>03</span><p>Os contatos chegam à operação da própria loja.</p></div>
        </div>
      </section>

      {(temAnuncios || temWhatsApp) && (
        <section className="aurox-integration-section">
          <div className="aurox-integration-section-head">
            <div><span className="aurox-integration-kicker">CANAIS E MARKETPLACES</span><h2>Conecte suas plataformas</h2></div>
            {carregandoConexoes && <span className="aurox-integration-loading">Verificando conexões…</span>}
          </div>

          <div className="aurox-integration-grid">
            {(temAnuncios || temWhatsApp) && (
            <article className="aurox-integration-card aurox-integration-meta-card">
              <div className="aurox-integration-card-main">
                <div className="aurox-integration-brand aurox-brand-meta"><Facebook className="h-6 w-6" /></div>
                <div className="aurox-integration-card-copy">
                  <div className="aurox-integration-title-row">
                    <h3>Facebook, Instagram e WhatsApp</h3>
                    {metaFacebookConnected && whatsappConnected && <span className="aurox-integration-status">2/2 conectados</span>}
                    {metaFacebookConnected && !whatsappConnected && <span className="aurox-integration-status">Etapa 1 concluída</span>}
                  </div>
                  <p>Uma jornada guiada para vincular Página, Instagram e WhatsApp Business à mesma empresa.</p>
                  <small>Use a conta Facebook que administra os ativos comerciais da loja.</small>
                </div>
              </div>
              <div className="aurox-meta-actions">
                {!metaFacebookConnected ? (
                  <button type="button" disabled={!!busy} onClick={conectarMeta} className="aurox-integration-action aurox-action-meta">
                    <Facebook className="h-4 w-4" />
                    {busy === 'meta' ? 'Conectando…' : 'Começar conexão Meta'}
                  </button>
                ) : temWhatsApp && !whatsappConnected ? (
                  <div className="aurox-whatsapp-inline" data-aurox-whatsapp="meta">
                    <small className="aurox-integration-note">Etapa 2 de 2 · agora autorize o número WhatsApp Business da loja.</small>
                    <MetaEmbeddedSignup empresaId={empresa} onConnected={() => atualizarConexoes()} />
                  </div>
                ) : (
                  <div className="aurox-meta-complete" role="status">
                    <span className="aurox-integration-status">Página Facebook conectada</span>
                    {instagramConnected ? (
                      <span className="aurox-integration-status">Instagram @{metaFacebookConnection?.instagram_username || 'profissional'} conectado</span>
                    ) : (
                      <small className="aurox-integration-note">Nenhuma conta profissional do Instagram foi identificada vinculada a esta Página.</small>
                    )}
                    {temWhatsApp && <span className="aurox-integration-status">WhatsApp Business conectado</span>}
                    <small>Todos os canais autorizados estão vinculados à empresa selecionada.</small>
                  </div>
                )}
              </div>
            </article>
            )}

            {temAnuncios && (
            <>
            <button type="button" disabled={!!busy} onClick={conectarML} className="aurox-integration-card aurox-integration-click-card">
              <div className="aurox-integration-brand aurox-brand-ml"><Store className="h-6 w-6" /></div>
              <div className="aurox-integration-card-copy">
                <div className="aurox-integration-title-row"><h3>Mercado Livre</h3>{statusDe('mercadolivre') && <span className="aurox-integration-status">Conectado</span>}</div>
                <p>Login oficial Mercado Livre. A loja autoriza a própria conta e mantém seus tokens separados.</p>
                <span className="aurox-integration-card-link">{busy === 'ml' ? 'Conectando…' : 'Conectar conta'} <span aria-hidden="true">↗</span></span>
              </div>
            </button>

            <button type="button" disabled={!!busy} onClick={conectarOlx} className="aurox-integration-card aurox-integration-click-card">
              <div className="aurox-integration-brand aurox-brand-olx">OL</div>
              <div className="aurox-integration-card-copy">
                <div className="aurox-integration-title-row"><h3>OLX</h3>{statusDe('olx') && <span className="aurox-integration-status">Conectado</span>}</div>
                <p>Autorize a conta da loja para integrar anúncios e leads. Requer homologação da Aurox como integradora.</p>
                <span className="aurox-integration-card-link">{busy === 'olx' ? 'Conectando…' : 'Conectar conta'} <span aria-hidden="true">↗</span></span>
              </div>
            </button>

            <article className="aurox-integration-card">
              <div className="aurox-integration-brand aurox-brand-webmotors">W</div>
              <div className="aurox-integration-card-copy">
                <h3>Webmotors</h3>
                <p>Acesse o Cockpit para autorizar o usuário Integrador de API da concessionária.</p>
                <a href="https://www.cockpit.com.br/inventory/php/integracoes" target="_blank" rel="noopener noreferrer" className="aurox-integration-card-link">Abrir Cockpit <span aria-hidden="true">↗</span></a>
                <small className="aurox-integration-note">A conexão será concluída após o fluxo de autenticação do integrador da loja.</small>
              </div>
            </article>

            <article className="aurox-integration-card">
              <div className="aurox-integration-brand aurox-brand-icarros">iC</div>
              <div className="aurox-integration-card-copy">
                <h3>iCarros</h3>
                <p>Acesse a área de revendas para autorizar o integrador quando a conexão estiver liberada para a loja.</p>
                <a href="https://portalrevenda.icarros.com.br" target="_blank" rel="noopener noreferrer" className="aurox-integration-card-link">Abrir iCarros <span aria-hidden="true">↗</span></a>
                <small className="aurox-integration-note">A ativação técnica depende do credenciamento do integrador.</small>
              </div>
            </article>

            {CANAIS_CHAVE.map((c) => {
              const st = statusDe(c.id);
              const aberto = canalAberto === c.id;
              return (
                <article key={c.id} className="aurox-integration-card aurox-integration-expand-card">
                  <button type="button" className="aurox-integration-expand-trigger" onClick={() => {
                    setCanalAberto(aberto ? '' : c.id);
                    setApiKey('');
                    setClientId('');
                  }}>
                    <div className="aurox-integration-brand aurox-brand-generic">{c.label.slice(0, 2)}</div>
                    <div className="aurox-integration-card-copy">
                      <div className="aurox-integration-title-row"><h3>{c.label}</h3>{st && <span className="aurox-integration-status">{st.status}</span>}</div>
                      <p>Integração técnica do parceiro, com credenciais fornecidas à loja.</p>
                      <span className="aurox-integration-card-link">{aberto ? 'Fechar configuração' : 'Configurar conexão'} {aberto ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}</span>
                    </div>
                  </button>
                  {aberto && (
                    <div className="aurox-integration-credentials">
                      <p>{c.hint}</p>
                      <label>Chave / token da loja
                        <input value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="Cole a credencial fornecida pelo parceiro" autoComplete="off" />
                      </label>
                      <label>Client ID / Partner ID (se houver)
                        <input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Opcional" autoComplete="off" />
                      </label>
                      <button type="button" disabled={!!busy || (!apiKey && !clientId)} onClick={() => salvarCredencial(c.id)} className="aurox-integration-action aurox-action-primary">
                        {busy === c.id ? 'Salvando…' : 'Conectar ' + c.label}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
            </>
            )}
          </div>
        </section>
      )}

      {webhookGerado && (
        <section className="aurox-integration-webhook">
          <div><strong>URL de webhook do parceiro</strong><p>Cole esta URL no painel correspondente, quando solicitado.</p></div>
          <code>{webhookGerado}</code>
          <button type="button" onClick={() => navigator.clipboard.writeText(webhookGerado)}><Copy className="h-4 w-4" /> Copiar URL</button>
        </section>
      )}

      <section className="aurox-integrations-connections">
        <div className="aurox-integration-section-head">
          <div><span className="aurox-integration-kicker">VISÃO DA EMPRESA</span><h2>Conexões registradas</h2></div>
          <button type="button" onClick={() => atualizarConexoes()} className="aurox-integration-refresh" aria-label="Atualizar conexões"><RefreshCcw className="h-4 w-4" /></button>
        </div>
        {carregandoConexoes && <p className="aurox-integration-empty">Consultando conexões desta empresa…</p>}
        {!carregandoConexoes && oauth.length === 0 && <p className="aurox-integration-empty">Esta empresa ainda não possui conexões registradas.</p>}
        {oauth.filter((o) => String(o.empresa_id) === empresa && (temAnuncios || (temWhatsApp && /whatsapp|zapi/i.test(o.provedor)))).map((o) => (
          <div key={o.id} className="aurox-connection-row">
            <div><strong>{o.label || o.provedor}</strong><small>{o.provedor} · {o.empresa_nome}</small></div>
            <div className="aurox-connection-actions">
              <span className={o.status === 'conectado' ? 'is-connected' : ''}>{o.status}</span>
              <button type="button" onClick={() => desconectar(o.id, o.label || o.provedor)}>Desconectar</button>
            </div>
          </div>
        ))}
      </section>
    </div>
  );
}
