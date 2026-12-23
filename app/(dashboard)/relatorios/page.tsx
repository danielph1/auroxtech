'use client';

import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { Activity, ArrowDownRight, ArrowUpRight, FileText, LockKeyhole, RefreshCw, ShieldCheck, Wallet } from 'lucide-react';
import { useAuth } from '@/contexts/auth-context';
import { api } from '@/lib/api';
import { toast } from 'sonner';

type ReportRecord = {
  id: number;
  semana_inicio: string;
  semana_fim: string;
  prazo_emissao_ate: string;
  criado_em: string;
  dados: any;
};

const brl = (value: unknown) => value == null
  ? 'Não informado'
  : new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(value));
const qty = (value: unknown) => Number(value || 0).toLocaleString('pt-BR');
const percent = (value: unknown) => value == null ? '—' : Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%';
const dateBR = (value: unknown) => value ? String(value).slice(0, 10).split('-').reverse().join('/') : '—';
const dateTimeBR = (value: unknown) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(String(value))) : '—';

function Metric({ label, value, note, icon: Icon }: { label: string; value: string; note?: string; icon?: any }) {
  return <div className="min-w-0 rounded-2xl border border-border bg-card p-4">
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>{label}</span>{Icon && <Icon size={16} className="shrink-0 text-primary" />}
    </div>
    <div className="mt-2 break-words text-2xl font-semibold tracking-tight">{value}</div>
    {note && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{note}</p>}
  </div>;
}

function Panel({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
    <h2 className="text-base font-semibold">{title}</h2>
    {subtitle && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{subtitle}</p>}
    <div className="mt-4">{children}</div>
  </section>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">{children}</div>;
}

function Table({ headers, rows }: { headers: string[]; rows: React.ReactNode[][] }) {
  return <div className="max-w-full overflow-x-auto">
    <table className="w-full min-w-[620px] text-left text-sm">
      <thead><tr className="border-b border-border text-xs text-muted-foreground">
        {headers.map((header) => <th className="whitespace-nowrap px-3 py-3 font-medium" key={header}>{header}</th>)}
      </tr></thead>
      <tbody>{rows.map((row, index) => <tr className="border-b border-border/60 last:border-0" key={index}>
        {row.map((cell, cellIndex) => <td className="px-3 py-3 align-top" key={cellIndex}>{cell}</td>)}
      </tr>)}</tbody>
    </table>
  </div>;
}

const TABS = [
  { id: 'leads', label: 'Leads gerais' },
  { id: 'qualificacao', label: 'Qualificação' },
  { id: 'desempenho', label: 'Desempenho' },
  { id: 'financeiro', label: 'Financeiro' },
  { id: 'calendario', label: 'Quitações e débitos' },
  { id: 'fiscal', label: 'Fiscal e tributos' },
];

export default function RelatoriosPage() {
  const { user } = useAuth();
  const role = String(user?.tipo || '').toLowerCase();
  const autorizado = ['admin', 'superadmin', 'vendedor'].includes(role);
  const superadmin = role === 'superadmin';
  const vendedor = role === 'vendedor';
  const queryClient = useQueryClient();
  const [empresa, setEmpresa] = useState('');
  const [aba, setAba] = useState('leads');
  const [relatorioSelecionado, setRelatorioSelecionado] = useState('');
  const [emitindo, setEmitindo] = useState(false);

  const empresas = useQuery({
    queryKey: ['relatorios-empresas'],
    enabled: superadmin,
    queryFn: async () => (await api.get('/integracoes/empresas')).data as Array<{ id: number; nome: string }>,
    staleTime: 5 * 60 * 1000,
  });

  useEffect(() => {
    if (superadmin && empresas.data?.length) setEmpresa((old) => old || String(empresas.data![0].id));
  }, [superadmin, empresas.data]);

  useEffect(() => {
    setRelatorioSelecionado('');
  }, [empresa]);

  const pronto = autorizado && (!superadmin || Boolean(empresa));
  const relatorios = useQuery({
    queryKey: ['relatorios-semanais', empresa, role, user?.id],
    enabled: pronto,
    queryFn: async () => (await api.get('/relatorios', {
      params: { empresa_id: superadmin ? empresa : undefined },
    })).data,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const history: ReportRecord[] = Array.isArray(relatorios.data?.historico) ? relatorios.data.historico : [];
  const selected = useMemo(
    () => history.find((item) => String(item.id) === relatorioSelecionado) || history[0] || null,
    [history, relatorioSelecionado],
  );
  const data = selected?.dados;
  const moduleAccess = relatorios.data?.modulos || {};
  const tabs = TABS.filter((tab) => {
    if (tab.id === 'financeiro' || tab.id === 'calendario') return !vendedor && moduleAccess.financeiro;
    if (tab.id === 'fiscal') return !vendedor && moduleAccess.fiscal;
    return true;
  });

  async function emitir() {
    setEmitindo(true);
    try {
      await api.post('/relatorios', { empresa_id: superadmin ? Number(empresa) : undefined });
      toast.success('Relatório semanal emitido e protegido.');
      setRelatorioSelecionado('');
      await queryClient.invalidateQueries({ queryKey: ['relatorios-semanais', empresa, role, user?.id] });
    } catch (error: any) {
      toast.error(error?.response?.data?.error || 'Não foi possível emitir o relatório.');
    } finally {
      setEmitindo(false);
    }
  }

  if (!autorizado) return <div className="mx-auto max-w-2xl rounded-2xl border bg-card p-6 text-sm text-muted-foreground">
    Relatórios estão disponíveis somente para administradores e vendedores. Seu cargo não possui este acesso.
  </div>;

  if (!pronto) return <div className="mx-auto max-w-3xl space-y-3">
    <h1 className="text-2xl font-semibold">Relatórios semanais</h1>
    <label className="block max-w-md text-sm">Empresa
      <select className="mt-2 w-full rounded-xl border bg-card p-3" value={empresa} onChange={(event) => setEmpresa(event.target.value)}>
        <option value="">Selecione uma empresa</option>
        {(empresas.data || []).map((item: any) => <option key={item.id} value={item.id}>{item.nome}</option>)}
      </select>
    </label>
  </div>;

  if (relatorios.isLoading) return <div className="p-6 text-sm text-muted-foreground">Consultando relatório protegido...</div>;
  if (relatorios.isError) return <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-5 text-sm text-rose-500">
    {(relatorios.error as any)?.response?.data?.error || 'Não foi possível consultar os relatórios.'}
  </div>;

  const currentPeriod = relatorios.data?.periodoDisponivel;
  const alreadyReleased = Boolean(relatorios.data?.jaLiberado);
  const canGenerate = Boolean(relatorios.data?.podeGerar);
  const viewer = relatorios.data?.visualizador || data?.visualizador || {};
  const company = data?.empresa || relatorios.data?.empresa || {};
  const dateLabel = selected ? dateBR(selected.semana_inicio) + ' a ' + dateBR(selected.semana_fim) : 'Nenhum relatório emitido';

  function tabButton(tab: { id: string; label: string }) {
    return <button key={tab.id} type="button" onClick={() => setAba(tab.id)}
      className={'shrink-0 rounded-full border px-4 py-2 text-sm transition ' +
        (aba === tab.id ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card hover:bg-muted')}>
      {tab.label}
    </button>;
  }

  return <div className="mx-auto max-w-7xl space-y-5 pb-28">
    <header className="rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-primary">Relatório confidencial</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">{company.nome || (superadmin ? 'Selecione a empresa' : 'Sua empresa')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {company.telefone ? company.telefone + ' · ' : ''}
            {company.lojas_ativas != null ? qty(company.lojas_ativas) + ' lojas ativas · ' : ''}
            {company.usuarios_ativos != null ? qty(company.usuarios_ativos) + ' pessoas ativas' : ''}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            {viewer.nome || user?.nome || user?.login} · {viewer.cargo || role}
            {(viewer.loja || user?.loja) ? ' · Loja ' + (viewer.loja || user?.loja) : ''}
          </p>
        </div>
        <div className="shrink-0 text-right">
          <div className="flex items-center justify-end gap-2 text-sm font-semibold tracking-[0.14em]">
            <span className="flex size-8 items-center justify-center rounded-lg border border-border text-base">A</span>
            AUROX TECH
          </div>
          <p className="mt-1 text-xs text-muted-foreground">Relatórios protegidos</p>
        </div>
      </div>
    </header>

    {superadmin && <label className="block max-w-md text-sm">Empresa para consulta
      <select className="mt-2 w-full rounded-xl border bg-card p-3" value={empresa} onChange={(event) => setEmpresa(event.target.value)}>
        {(empresas.data || []).map((item: any) => <option key={item.id} value={item.id}>{item.nome}</option>)}
      </select>
    </label>}

    <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-4">
      <div>
        <p className="text-xs text-muted-foreground">Última semana fechada</p>
        <h2 className="mt-1 text-lg font-semibold">{dateLabel}</h2>
        {selected && <p className="mt-1 text-xs text-muted-foreground">
          Emitido em {dateTimeBR(selected.criado_em)} · Emissão da semana até {dateBR(selected.prazo_emissao_ate)}
        </p>}
        {!selected && currentPeriod && <p className="mt-1 text-xs text-muted-foreground">
          Período {dateBR(currentPeriod.inicio)} a {dateBR(currentPeriod.fim)} · prazo de emissão até {dateBR(currentPeriod.prazoEmissao)}
        </p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {history.length > 1 && <select aria-label="Escolher relatório anterior" className="rounded-xl border bg-background px-3 py-2 text-sm"
          value={relatorioSelecionado || String(history[0]?.id || '')} onChange={(event) => setRelatorioSelecionado(event.target.value)}>
          {history.map((item) => <option key={item.id} value={item.id}>{dateBR(item.semana_inicio)} a {dateBR(item.semana_fim)} · {dateTimeBR(item.criado_em)}</option>)}
        </select>}
        <button type="button" onClick={() => void relatorios.refetch()} className="inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-sm hover:bg-muted">
          <RefreshCw size={15} /> Atualizar
        </button>
        {canGenerate && <button type="button" disabled={emitindo} onClick={() => void emitir()}
          className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50">
          <FileText size={16} /> {emitindo ? 'Emitindo...' : superadmin ? 'Gerar relatório agora' : 'Emitir relatório da semana'}
        </button>}
      </div>
    </section>

    {!selected && <Empty>
      {canGenerate
        ? (superadmin ? 'Você pode emitir ou reemitir o relatório desta empresa sempre que precisar.' : 'O relatório desta semana ainda não foi emitido. Use “Emitir relatório da semana” para criar o retrato dos dados já registrados.')
        : 'Ainda não existe relatório arquivado. A emissão ocorre até cinco dias após o fechamento da semana; a próxima janela será aberta após o próximo fechamento semanal.'}
    </Empty>}

    {alreadyReleased && <p className="text-xs text-muted-foreground">
      {superadmin ? 'Já existe um relatório deste período. Você pode gerar outra versão agora, sem limite de emissões.' : 'O relatório do período mais recente já foi liberado. Uma nova emissão fica disponível na próxima janela semanal.'}
    </p>}

    {selected && <div className="flex items-start gap-2 rounded-xl border border-border bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
      <LockKeyhole size={15} className="mt-0.5 shrink-0" />
      Este documento é um retrato fechado dos dados da empresa no período. Alterações feitas depois da emissão não modificam este relatório.
    </div>}

    {selected && <nav className="flex gap-2 overflow-x-auto pb-1" aria-label="Seções do relatório">
      {tabs.map(tabButton)}
    </nav>}

    {selected && aba === 'leads' && <div className="space-y-4">
      <div className="grid gap-3 grid-cols-2 xl:grid-cols-5">
        <Metric label="Leads recebidos" value={qty(data?.leads?.total)} note="Entradas na semana encerrada." icon={Activity} />
        <Metric label="Responderam" value={qty(data?.leads?.respondidos)} note={percent(data?.leads?.taxa_resposta) + ' dos leads.'} />
        <Metric label="Fichas geradas" value={qty(data?.leads?.fichas)} note={percent(data?.leads?.taxa_ficha) + ' dos leads.'} />
        <Metric label="Aprovados" value={qty(data?.leads?.aprovados)} note={percent(data?.leads?.taxa_aprovacao) + ' dos leads.'} />
        <Metric label="Vendas concluídas" value={qty(data?.leads?.vendidos)} note={percent(data?.leads?.taxa_venda) + ' dos leads.'} />
      </div>
      <div className="grid gap-3 grid-cols-2 sm:grid-cols-3">
        <Metric label="Entradas na triagem" value={qty(data?.leads?.triagem?.entradas)} note="Contatos que chegaram à fila de triagem no período." />
        <Metric label="Aguardando atendimento" value={qty(data?.leads?.triagem?.aguardando)} note="Triagens ainda marcadas como aguardando." />
        <Metric label="Ainda sem lead no CRM" value={qty(data?.leads?.triagem?.nao_convertidos)} note="Registros de triagem sem ficha de lead vinculada." />
      </div>
      <Panel title="Entradas ao longo da semana" subtitle="Cada barra mostra quantos leads chegaram em cada dia. A comparação não mistura semanas diferentes.">
        {data?.leads?.evolucao?.length
          ? <ResponsiveContainer width="100%" height={280}>
              <BarChart data={data.leads.evolucao}>
                <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                <XAxis dataKey="dia" tickFormatter={(v) => dateBR(v).slice(0, 5)} fontSize={11} />
                <YAxis allowDecimals={false} fontSize={11} />
                <Tooltip labelFormatter={(v) => dateBR(v)} />
                <Legend />
                <Bar dataKey="leads" name="Leads" fill="#8c72d8" radius={[5, 5, 0, 0]} />
                <Bar dataKey="respondidos" name="Respondidos" fill="#62b99b" radius={[5, 5, 0, 0]} />
                <Bar dataKey="vendidos" name="Vendas" fill="#dfa65f" radius={[5, 5, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          : <Empty>Sem leads registrados neste período.</Empty>}
      </Panel>
      <Panel title="De onde vieram os contatos" subtitle="A origem ajuda a entender quais canais estão trazendo oportunidades.">
        {data?.leads?.origens?.length
          ? <Table headers={['Origem', 'Leads', 'Responderam', 'Fichas', 'Vendas']} rows={data.leads.origens.map((item: any) => [
              item.origem, qty(item.leads), qty(item.respondidos), qty(item.fichas), qty(item.vendidos),
            ])} />
          : <Empty>Não há origem identificada nos leads deste período.</Empty>}
      </Panel>
    </div>}

    {selected && aba === 'qualificacao' && <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="Completude média" value={data?.qualificacao?.media == null ? '—' : qty(data.qualificacao.media) + '/100'}
          note="Quanto mais campos essenciais preenchidos, melhor a informação disponível." />
        <Metric label="Cadastros completos" value={qty(data?.qualificacao?.completos)} note="75 pontos ou mais." />
        <Metric label="Cadastros parciais" value={qty(data?.qualificacao?.parciais)} note="Entre 50 e 74 pontos." />
        <Metric label="Cadastros incompletos" value={qty(data?.qualificacao?.incompletos)} note="Abaixo de 50 pontos." />
      </div>
      <Panel title="Completude por origem" subtitle="A nota verifica nome, contato, interesse no veículo e observação. Ela mede a qualidade do cadastro, não a vontade do cliente de comprar.">
        {data?.leads?.origens?.length
          ? <Table headers={['Origem', 'Leads', 'Cadastro médio', 'Conversão em venda']} rows={data.leads.origens.map((item: any) => [
              item.origem, qty(item.leads), item.completude_media == null ? '—' : qty(item.completude_media) + '/100', percent(item.conversao),
            ])} />
          : <Empty>Sem amostra suficiente para comparar as origens.</Empty>}
      </Panel>
      <p className="rounded-xl border border-border bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
        A pontuação não classifica pessoas nem prevê compra. Ela mostra se a equipe registrou os dados mínimos para dar continuidade ao atendimento.
      </p>
    </div>}

    {selected && aba === 'desempenho' && <div className="space-y-4">
      <Panel title={vendedor ? 'Seu resultado na semana' : 'Resultado por vendedor'}
        subtitle="Os indicadores consideram a carteira atribuída a cada vendedor no momento da emissão. Uma transferência pode alterar a atribuição.">
        {data?.desempenho?.length
          ? <>
              <ResponsiveContainer width="100%" height={280}>
                <BarChart data={data.desempenho} margin={{ left: 0, right: 8, bottom: 18 }}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                  <XAxis dataKey="nome" interval={0} angle={-15} textAnchor="end" height={58} fontSize={11} />
                  <YAxis allowDecimals={false} fontSize={11} />
                  <Tooltip />
                  <Legend />
                  <Bar dataKey="leads" name="Leads" fill="#8c72d8" radius={[5, 5, 0, 0]} />
                  <Bar dataKey="vendidos" name="Vendas" fill="#62b99b" radius={[5, 5, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
              <Table headers={['Vendedor', 'Loja', 'Leads', 'Respostas', 'Fichas', 'Aprovações', 'Vendas', 'Conversão']}
                rows={data.desempenho.map((item: any) => [
                  item.nome, item.loja, qty(item.leads), qty(item.respondidos), qty(item.fichas),
                  qty(item.aprovados), qty(item.vendidos), percent(item.conversao),
                ])} />
            </>
          : <Empty>Sem movimentação de leads atribuída neste período.</Empty>}
      </Panel>
      {!vendedor && <p className="text-xs text-muted-foreground">
        Use a comparação para identificar onde apoiar a equipe. Ela não considera sozinha qualidade da carteira, estoque, crédito ou dificuldade de cada atendimento.
      </p>}
    </div>}

    {selected && aba === 'financeiro' && !vendedor && <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="Entradas recebidas" value={brl(data?.financeiro?.entradas)} note="Somente movimentos confirmados no caixa." icon={ArrowDownRight} />
        <Metric label="Saídas pagas" value={brl(data?.financeiro?.saidas)} note="Somente movimentos confirmados no caixa." icon={ArrowUpRight} />
        <Metric label="Saldo do caixa" value={brl(Number(data?.financeiro?.entradas || 0) - Number(data?.financeiro?.saidas || 0))}
          note="Entradas confirmadas menos saídas confirmadas." icon={Wallet} />
        <Metric label="Documentos emitidos" value={qty(data?.financeiro?.documentos)}
          note={brl(data?.financeiro?.valor_documentado) + ' em valores documentados. Documento não comprova pagamento.'} />
      </div>
      <Panel title="Movimentação diária" subtitle="O gráfico mostra apenas entradas e saídas já confirmadas. Previsões e contas em aberto não entram no caixa realizado.">
        {data?.financeiro?.evolucao?.length
          ? <ResponsiveContainer width="100%" height={280}>
              <BarChart data={data.financeiro.evolucao}>
                <CartesianGrid strokeDasharray="3 3" opacity={0.2} />
                <XAxis dataKey="dia" tickFormatter={(v) => dateBR(v).slice(0, 5)} fontSize={11} />
                <YAxis fontSize={11} />
                <Tooltip labelFormatter={(v) => dateBR(v)} formatter={(v: any) => brl(v)} />
                <Legend />
                <Bar dataKey="entradas" name="Entradas" fill="#62b99b" radius={[5, 5, 0, 0]} />
                <Bar dataKey="saidas" name="Saídas" fill="#d47e8e" radius={[5, 5, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          : <Empty>Sem movimentos financeiros confirmados nessa semana.</Empty>}
      </Panel>
    </div>}

    {selected && aba === 'calendario' && !vendedor && <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Metric label="A receber" value={brl(data?.calendario?.a_receber)} note="Saldo ainda não recebido nas parcelas do calendário." />
        <Metric label="A pagar" value={brl(data?.calendario?.a_pagar)} note="Saldo ainda não pago nas parcelas do calendário." />
        <Metric label="Recebimentos vencidos" value={brl(data?.calendario?.receber_vencido)} note="Parcelas de entrada com vencimento passado." />
        <Metric label="Pagamentos vencidos" value={brl(data?.calendario?.pagar_vencido)} note="Parcelas de saída com vencimento passado." />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Metric label="Parcelas quitadas" value={qty(data?.calendario?.parcelas_quitadas)} />
        <Metric label="Parcelas parciais" value={qty(data?.calendario?.parcelas_parciais)} />
        <Metric label="Valores não informados" value={qty(data?.calendario?.valores_nao_informados)} note="Não entram na soma de débitos até serem preenchidos." />
      </div>
      <Panel title="Próximos vencimentos e débitos em aberto" subtitle="Até 12 compromissos com saldo pendente, ordenados pelo vencimento. O saldo já desconta pagamentos e descontos registrados.">
        {data?.calendario?.itens?.length
          ? <Table headers={['Vencimento', 'Tipo', 'Descrição', 'Loja', 'Recebido', 'Saldo aberto']} rows={data.calendario.itens.map((item: any) => [
              dateBR(item.vencimento), item.tipo === 'entrada' ? 'A receber' : 'A pagar',
              item.descricao, item.loja || '—', brl(item.recebido), brl(item.saldo),
            ])} />
          : <Empty>Não há parcelas em aberto registradas no calendário.</Empty>}
      </Panel>
      <p className="text-xs text-muted-foreground">A quitação considera pagamentos não estornados e descontos registrados nas parcelas. Confira os comprovantes antes de considerar uma dívida encerrada.</p>
    </div>}

    {selected && aba === 'fiscal' && !vendedor && <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <Metric label="Simulações realizadas" value={qty(data?.fiscal?.simulacoes)} note="Simulações fiscais salvas na semana." />
        <Metric label="Tributos estimados" value={brl(data?.fiscal?.tributo_estimado)} note="Estimativa registrada, não guia ou imposto pago." />
        <Metric label="Margem após estimativa" value={brl(data?.fiscal?.margem_estimada)} note="Resultado das simulações salvas." />
      </div>
      <Panel title="Simulações por regime" subtitle="Valores estimados pelas simulações do módulo Fiscal e Tributos.">
        {data?.fiscal?.por_regime?.length
          ? <Table headers={['Regime', 'Simulações', 'Tributo estimado']} rows={data.fiscal.por_regime.map((item: any) => [
              item.regime || 'Não informado', qty(item.simulacoes), brl(item.tributo_estimado),
            ])} />
          : <Empty>Nenhuma simulação fiscal foi salva nessa semana.</Empty>}
      </Panel>
      <p className="rounded-xl border border-border bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
        Este relatório não calcula uma obrigação tributária oficial, não transmite declarações e não substitui o contador. Mostra apenas as simulações que foram salvas no Aurox.
      </p>
    </div>}

    {selected && <footer className="space-y-2 rounded-2xl border border-border bg-card p-4 text-xs leading-relaxed text-muted-foreground sm:p-5">
      <div className="flex items-center gap-2 font-semibold text-foreground"><ShieldCheck size={16} /> Privacidade e responsabilidade</div>
      <p>Dados protegidos por Aurox Tech. Não compartilhe este relatório com pessoas de fora. As informações aqui reunidas são assunto interno da empresa e devem ser tratadas com confidencialidade.</p>
      <p>Este documento contém dados agregados do período e foi emitido para o usuário identificado no cabeçalho. Cada acesso é limitado à empresa ou à carteira do vendedor autenticado.</p>
      <div className="pt-1 font-semibold tracking-[0.12em]">AUROX TECH · TECNOLOGIA E GESTÃO</div>
    </footer>}
  </div>;
}
