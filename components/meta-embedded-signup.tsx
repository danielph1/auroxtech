'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { toast } from 'sonner';
import { MessageCircle } from 'lucide-react';

declare global {
  interface Window {
    FB?: any;
    fbAsyncInit?: () => void;
  }
}

type SessionInfo = {
  phone_number_id?: string;
  waba_id?: string;
  messaging_account_ids?: string[];
  business_id?: string;
  event?: string;
  error_message?: string;
};

const META_GRAPH_VERSION = 'v27.0';

export function MetaEmbeddedSignup({
  empresaId,
  onConnected,
}: {
  empresaId: number | string;
  onConnected?: () => void;
}) {
  const [sdkReady, setSdkReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const sessionRef = useRef<SessionInfo>({});
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const rawAppId = process.env.NEXT_PUBLIC_META_APP_ID || '';
  const appId = String(rawAppId)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^["']|["']$/g, '');
  const configId = String(
    process.env.NEXT_PUBLIC_META_CONFIG_ID || process.env.NEXT_PUBLIC_WHATSAPP_CONFIG_ID || '',
  ).trim();

  useEffect(() => {
    if (!appId || !/^\d{6,20}$/.test(appId)) return;

    const onMessage = (event: MessageEvent) => {
      try {
        const origin = new URL(event.origin);
        if (origin.hostname !== 'facebook.com' && !origin.hostname.endsWith('.facebook.com')) return;
        const raw = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (raw?.type !== 'WA_EMBEDDED_SIGNUP') return;

        const d = raw.data || {};
        const messagingIds = Array.isArray(d.messaging_account_ids)
          ? d.messaging_account_ids.map((id: unknown) => String(id)).filter((id: string) => /^\\d{5,30}$/.test(id))
          : [];
        sessionRef.current = {
          phone_number_id: d.phone_number_id || d.phoneNumberId,
          waba_id: d.waba_id || d.wabaId || messagingIds[0],
          messaging_account_ids: messagingIds,
          business_id: d.business_id || d.businessId,
          event: raw.event,
          error_message: d.error_message || d.errorMessage,
        };
      } catch {
        /* ignore mensagens que não pertencem ao Embedded Signup */
      }
    };
    window.addEventListener('message', onMessage);

    if (window.FB) {
      try {
        window.FB.init({ appId, cookie: true, xfbml: false, version: META_GRAPH_VERSION });
      } catch {
        /* already inited */
      }
      setSdkReady(true);
    } else {
      window.fbAsyncInit = function () {
        window.FB.init({
          appId,
          cookie: true,
          xfbml: false,
          version: META_GRAPH_VERSION,
        });
        setSdkReady(true);
      };
      if (!document.getElementById('facebook-jssdk')) {
        const s = document.createElement('script');
        s.id = 'facebook-jssdk';
        s.async = true;
        s.src = 'https://connect.facebook.net/pt_BR/sdk.js';
        s.onerror = () => toast.error('Falha ao carregar SDK Facebook');
        document.body.appendChild(s);
      }
    }

    return () => {
      window.removeEventListener('message', onMessage);
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [appId]);

  const stopLoading = useCallback(() => {
    setLoading(false);
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  const launch = useCallback(() => {
    if (!empresaId) {
      toast.error('Selecione a empresa antes');
      return;
    }
    if (!appId || !/^\d{6,20}$/.test(appId)) {
      toast.error('Falta NEXT_PUBLIC_META_APP_ID (deve ser o mesmo App ID usado no login Facebook)');
      return;
    }
    if (!configId) {
      toast.error(
        'Falta NEXT_PUBLIC_META_CONFIG_ID (Embedded Signup no painel Meta → WhatsApp → Configuration ID)',
      );
      return;
    }
    if (!window.FB || typeof window.FB.login !== 'function') {
      toast.error('SDK Facebook ainda não pronto — aguarde 2s e tente de novo');
      return;
    }

    sessionRef.current = {};
    setLoading(true);
    timeoutRef.current = setTimeout(() => {
      stopLoading();
      toast.message('Meta demorou. Permita popups neste site e tente outra vez.');
    }, 90000);

    // IMPORTANTE: callback NÃO pode ser async — SDK Meta exige function síncrona
    window.FB.login(
      function (response: any) {
        void (async () => {
          try {
            if (!response || response.status === 'unknown') {
              stopLoading();
              toast.message('Login cancelado ou popup bloqueado');
              return;
            }
            if (!response.authResponse) {
              stopLoading();
              toast.message('Sem permissão WhatsApp Business');
              return;
            }
            const code = response.authResponse.code;
            if (!code) {
              stopLoading();
              toast.error('A Meta não devolveu o código de autorização. Tente novamente.');
              return;
            }

            // O evento de sessão e o código chegam por canais diferentes.
            // Aguarda brevemente o evento FINISH antes de enviar os IDs ao servidor.
            const deadline = Date.now() + 10000;
            while (
              (!sessionRef.current.phone_number_id ||
                (!sessionRef.current.waba_id && !sessionRef.current.messaging_account_ids?.length)) &&
              Date.now() < deadline
            ) {
              await new Promise((resolve) => setTimeout(resolve, 150));
            }

            const session = sessionRef.current;
            if (session.event !== 'FINISH' &&
                session.event !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING') {
              stopLoading();
              toast.error(session.error_message || 'A Meta não confirmou a conclusão do cadastro do WhatsApp.');
              return;
            }
            if (!session.phone_number_id || (!session.waba_id && !session.messaging_account_ids?.length)) {
              stopLoading();
              toast.error('A Meta não retornou o número e a conta do WhatsApp. Confira a configuração de login.');
              return;
            }

            const r = await api.post('/integracoes/oauth/whatsapp/embedded', {
              empresa_id: Number(empresaId),
              code,
              phone_number_id: session.phone_number_id,
              waba_id: session.waba_id,
              messaging_account_ids: session.messaging_account_ids || [],
              business_id: session.business_id,
              signup_event: session.event,
            });

            toast.success(r.data.message || 'WhatsApp da loja conectado');
            onConnected?.();
          } catch (e: any) {
            const d = e?.response?.data;
            toast.error(d?.message || d?.error || 'Falha no Embedded Signup');
          } finally {
            stopLoading();
          }
        })();
      },
      {
        config_id: configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: {
          setup: {},
          version: 'v5',
        },
      },
    );
  }, [appId, configId, empresaId, onConnected, stopLoading]);

  return (
    <button
      type="button"
      disabled={loading}
      onClick={launch}
      className="flex w-full items-center gap-4 rounded-2xl border border-emerald-500/40 bg-card p-5 text-left hover:border-emerald-500 transition disabled:opacity-60"
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-600 text-white">
        <MessageCircle className="h-7 w-7" />
      </div>
      <div className="flex-1">
        <div className="font-semibold text-lg">Conectar WhatsApp Business</div>
        <p className="text-sm text-muted-foreground">
          Etapa 2 da conexão Meta · autorize o número WhatsApp Business da mesma empresa
        </p>
        {!appId || !configId ? (
          <p className="mt-1 text-xs text-amber-500">
            Falta NEXT_PUBLIC_META_APP_ID ou NEXT_PUBLIC_META_CONFIG_ID no Vercel
          </p>
        ) : !sdkReady ? (
          <p className="mt-1 text-xs text-muted-foreground">Carregando SDK…</p>
        ) : loading ? (
          <p className="mt-1 text-xs text-emerald-400">Aguardando Meta…</p>
        ) : null}
      </div>
    </button>
  );
}
