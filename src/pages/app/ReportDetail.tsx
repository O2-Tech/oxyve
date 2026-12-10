import React, { useState, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AppShell } from '@/components/layout/AppShell';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { ReportStatusBadge } from '@/components/reports/ReportStatusBadge';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState, LoadError } from '@/components/ui/EmptyState';
import { Progress } from '@/components/ui/progress';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useReport, useRemoveExpenseFromReport } from '@/hooks/useReports';
import { useSubmitReportRpc } from '@/hooks/useCurrentReport';
import { useApproveReportRpc, useMarkReportPaidRpc } from '@/hooks/useReportActions';
import { useReviewExpense } from '@/hooks/useReviewExpense';
import { useExpensePolicy } from '@/hooks/usePolicy';
import { buildRejectionDraft } from '@/components/reports/reportRules';
import { useAuth } from '@/contexts/AuthContext';
import { formatCurrency, formatDate, marmitaNoteLine } from '@/lib/constants';
import { POSSIBLE_DUPLICATE_LABEL, possibleDuplicateHint } from '@/lib/possibleDuplicate';
import { RECEIPT_DATE_MISMATCH_LABEL, receiptDateDiffers, receiptDateHint } from '@/lib/receiptDate';
import { PaymentDetails } from '@/components/payments/PaymentDetails';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import {
  ArrowLeft, Send, CheckCircle2, XCircle, Trash2, Receipt, Wallet,
  MessageSquare, Clock, AlertTriangle, Loader2, Paperclip,
  ListChecks, ThumbsUp, ThumbsDown, MoreHorizontal, Download, FileSpreadsheet, FileText, History,
  Undo2, Info, Copy, CalendarX, Plus, Images, Pencil,
} from 'lucide-react';
import { QuickExpenseSheet } from '@/components/expenses/QuickExpenseSheet';
import { ExpenseFormDialog } from '@/components/expenses/ExpenseFormDialog';
import { useExpense } from '@/hooks/useExpenses';
import { AddExpensesToReportDialog } from '@/components/reports/AddExpensesToReportDialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { supabase } from '@/integrations/supabase/client';
import type { ExportableReport } from '@/lib/exportReport';
import { ReportHistory } from '@/components/reports/ReportHistory';
import { ReceiptPreviewDialog } from '@/components/reports/ReceiptPreviewDialog';
import { useReportEvents, type ReportEvent } from '@/hooks/useReportEvents';

// Sprint 3 — tipagem dos itens do relatório (consumidos via select com joins).
// Os hooks devolvem `unknown[]` por causa dos relacionamentos dinâmicos do
// PostgREST; centralizamos a interpretação aqui.
interface ReportExpense {
  id: string;
  date: string;
  description: string;
  amount_cents: number;
  currency?: string | null;
  payment_method?: string;
  is_reimbursable?: boolean | null;
  is_out_of_policy?: boolean | null;
  receipt_path?: string | null;
  category?: { name: string } | null;
  cost_center?: { name: string } | null;
  possible_duplicate_of?: string | null;
  duplicate_of?: { id: string; date: string; description: string } | null;
  receipt_date?: string | null;
}
interface ReportItem {
  id: string;
  expense: ReportExpense;
  review_decision?: 'approved' | 'rejected' | null;
  review_comment?: string | null;
}
interface ReportApproval {
  id: string;
  decision: 'approved' | 'rejected';
  decided_at: string;
  comment?: string | null;
  approver?: { full_name?: string | null } | null;
}
interface ReportExtras {
  start_date?: string | null;
  end_date?: string | null;
  submitted_late?: boolean | null;
  last_rejection_comment?: string | null;
  returned_at?: string | null;
}

/** Campos de regra de reembolso que o `useReport` ainda não traz no join. */
interface ExpenseRules {
  id: string;
  reimbursable_cents: number | null;
  food_days: number;
  is_event: boolean;
  is_out_of_policy: boolean;
  notes: string | null;
  late_decision: string | null;
}

/** Linha já interpretada: tudo que a UI precisa para uma despesa do relatório. */
interface Row {
  item: ReportItem;
  e: ReportExpense;
  amount: number;
  /** Quanto dessa despesa entra no reembolso (0 se não reembolsável ou reprovada). */
  reimb: number;
  /** Valor coberto pela política (nota limitada ao teto), antes da revisão do gestor. */
  covered: number;
  capped: boolean;
  /** Revisão mais recente do gestor reprovou o item: sai do reembolso. */
  rejected: boolean;
  foodDays: number;
  /** Observação da nota de marmitas (total ÷ dias trabalhados), se houver. */
  marmitaNote: string | null;
  outOfPolicy: boolean;
  outReason: string | null;
  latePending: boolean;
  notReimbursable: boolean;
  /** Mesma data+valor+categoria de outra despesa da pessoa (o banco marca, não bloqueia). */
  possibleDuplicate: boolean;
  duplicateHint: string | null;
  /** Data lida da nota ≠ dia da despesa (não bloqueia quem lança): "Nota de … · despesa em …". */
  receiptDateHint: string | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// Descrição longa sem espaço não pode empurrar o layout: quebra em qualquer ponto.
const WRAP = '[overflow-wrap:anywhere]';

export default function ReportDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const { user, isManager, isAdmin } = useAuth();

  const { data: report, isLoading, isError, refetch } = useReport(id!);
  const [editId, setEditId] = useState<string | null>(null);
  // Editar um lançamento sem sair do relatório: o form mostra de qual mês ele é.
  const { data: editData } = useExpense(editId ?? '');
  const editExpense = useMemo(
    () =>
      editData && report
        ? { ...editData, report: { id: report.id, title: report.title, status: report.status, start_date: report.start_date, end_date: report.end_date } }
        : null,
    [editData, report],
  );
  const submitReport = useSubmitReportRpc();
  const approveReport = useApproveReportRpc();
  const markAsPaid = useMarkReportPaidRpc();
  const removeExpense = useRemoveExpenseFromReport();
  const reviewExpense = useReviewExpense();
  // Teto de alimentação vem da política (editável em Configurações), não de texto fixo.
  const { data: policy } = useExpensePolicy();
  const foodDailyLimit = policy?.food_daily_limit_cents ?? null;

  const [isSubmitOpen, setIsSubmitOpen] = useState(false);
  const [isApproveOpen, setIsApproveOpen] = useState(false);
  const [isRejectOpen, setIsRejectOpen] = useState(false);
  const [isPaidOpen, setIsPaidOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [removeTarget, setRemoveTarget] = useState<ReportExpense | null>(null);
  const [isAddExpensesOpen, setIsAddExpensesOpen] = useState(false);
  const [isPhotosOpen, setIsPhotosOpen] = useState(false);
  const [receiptTarget, setReceiptTarget] = useState<{ path: string; title: string } | null>(null);

  // Individual expense rejection dialog
  const [rejectExpenseId, setRejectExpenseId] = useState<string | null>(null);
  const [rejectExpenseComment, setRejectExpenseComment] = useState('');

  const items = useMemo(
    () => ((report?.items as ReportItem[] | undefined) ?? []).filter((it) => !!it.expense),
    [report?.items]
  );
  const expenseIds = useMemo(() => items.map((it) => it.expense.id).sort(), [items]);

  // A chave começa com ['report', id]: qualquer invalidação do relatório refaz esta também.
  const { data: rules } = useQuery({
    queryKey: ['report', id, 'expense-rules', expenseIds.join(',')],
    enabled: !!id && expenseIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('expenses')
        .select('id, reimbursable_cents, food_days, is_event, is_out_of_policy, notes, late_decision')
        .in('id', expenseIds);
      if (error) throw error;
      const map: Record<string, ExpenseRules> = {};
      (data ?? []).forEach((r) => {
        map[r.id] = r as ExpenseRules;
      });
      return map;
    },
  });

  const rows: Row[] = useMemo(
    () =>
      items.map((item) => {
        const e = item.expense;
        const rule = rules?.[e.id];
        const amount = e.amount_cents ?? 0;
        const covered = rule?.reimbursable_cents ?? amount;
        const notReimbursable = e.is_reimbursable === false;
        const rejected = item.review_decision === 'rejected';
        const capped = covered < amount && !rule?.is_event;
        // Exceção é só evento/viagem. Nota limitada ao teto é uso normal da política
        // e ganha selo neutro (PolicyBadges), não motivo de exceção.
        const outOfPolicy = !!rule?.is_event;
        const outReason = outOfPolicy
          ? rule?.notes?.trim() ? `Evento: ${rule.notes.trim()}` : 'Evento/viagem'
          : null;
        return {
          item,
          e,
          amount,
          reimb: notReimbursable || rejected ? 0 : covered,
          covered,
          capped,
          rejected,
          foodDays: rule?.food_days ?? 1,
          marmitaNote: marmitaNoteLine(rule?.notes),
          outOfPolicy,
          outReason,
          latePending: rule?.late_decision === 'pending',
          notReimbursable,
          possibleDuplicate: !!e.possible_duplicate_of,
          duplicateHint: e.possible_duplicate_of ? possibleDuplicateHint(e.duplicate_of) : null,
          receiptDateHint:
            e.receipt_date && receiptDateDiffers(e.receipt_date, e.date) ? receiptDateHint(e.receipt_date, e.date) : null,
        };
      })
        // Em ordem de data: notas do mesmo dia ficam juntas (teto diário, duplicidade).
        .sort((a, b) => (a.e.date ?? '').localeCompare(b.e.date ?? '')),
    [items, rules]
  );

  const totalCents = report?.total_cents || 0;
  const reimbursableTotal = rows.reduce((s, r) => s + r.reimb, 0);
  const notReimbursedTotal = Math.max(totalCents - reimbursableTotal, 0);
  // Por que parte do lançado não entra no reembolso — cada centavo com um motivo.
  const outBreakdown = useMemo(() => {
    let rejected = 0;
    let capped = 0;
    let notReimb = 0;
    const rejectedRows: Row[] = [];
    for (const row of rows) {
      if (row.rejected) {
        rejected += row.amount;
        rejectedRows.push(row);
      } else if (row.notReimbursable) {
        notReimb += row.amount;
      } else if (row.capped) {
        capped += row.amount - row.covered;
      }
    }
    return { rejected, capped, notReimb, rejectedRows };
  }, [rows]);

  const { data: events } = useReportEvents(id);

  const r = report as (typeof report & ReportExtras) | undefined;
  const isOwner = report?.user_id === user?.id;
  const isReturned = report?.status === 'draft' && !!r?.last_rejection_comment;
  const canEdit = isOwner && report?.status === 'draft';
  // Decisão do negócio: gestor também aprova o próprio relatório (com a revisão item a item).
  const canApprove = isManager && report?.status === 'submitted';
  const canMarkPaid = isAdmin && report?.status === 'approved';
  const showReviewStatus =
    (isReturned && items.some((it) => it.review_decision)) || report?.status === 'rejected' || report?.status === 'approved' || report?.status === 'submitted';
  const busy = submitReport.isPending || approveReport.isPending || markAsPaid.isPending;

  // Count reviewed expenses (those with a decision from expense_reviews)
  const totalExpenses = items.length;
  const reviewedItems = items.filter((item) => item.review_decision);
  const reviewedCount = reviewedItems.length;
  const allReviewed = totalExpenses > 0 && reviewedCount >= totalExpenses;
  const reviewProgress = totalExpenses > 0 ? (reviewedCount / totalExpenses) * 100 : 0;
  const hasRejected = reviewedItems.some((item) => item.review_decision === 'rejected');
  const duplicateCount = rows.filter((row) => row.possibleDuplicate).length;

  // Os hooks de ação invalidam só as listas; o detalhe (['report', id]) ficava velho
  // até recarregar. Refaz aqui tudo que a tela e a casca mostram.
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['report', id] }),
      queryClient.invalidateQueries({ queryKey: ['reports'] }),
      queryClient.invalidateQueries({ queryKey: ['current-report'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard-context'] }),
      queryClient.invalidateQueries({ queryKey: ['expenses'] }),
    ]);

  // Erros já viram toast nos hooks; aqui só evitamos a rejeição não tratada.
  const run = async (fn: () => Promise<unknown>, after?: () => void) => {
    try {
      await fn();
      after?.();
    } catch {
      // noop
    } finally {
      await refresh();
    }
  };

  const handleApproveExpense = (expenseId: string) =>
    run(() => reviewExpense.mutateAsync({ expenseId, reportId: id!, decision: 'approved' }));

  const handleOpenRejectExpense = (expenseId: string) => {
    setRejectExpenseId(expenseId);
    setRejectExpenseComment('');
  };

  const handleRejectExpense = async () => {
    if (!rejectExpenseId || !rejectExpenseComment.trim()) return;
    await run(
      () =>
        reviewExpense.mutateAsync({
          expenseId: rejectExpenseId,
          reportId: id!,
          decision: 'rejected',
          comment: rejectExpenseComment.trim(),
        }),
      () => {
        setRejectExpenseId(null);
        setRejectExpenseComment('');
      }
    );
  };

  const handleSubmit = () => run(() => submitReport.mutateAsync(id!), () => setIsSubmitOpen(false));

  const handleApprove = () =>
    run(
      () => approveReport.mutateAsync({ reportId: id!, decision: 'approved', comment: comment || undefined }),
      () => {
        setIsApproveOpen(false);
        setComment('');
      }
    );

  // O banco apaga a revisão por item ao devolver: o motivo de cada item reprovado
  // já vem no texto (editável), senão o autor não sabe o que corrigir.
  const openRejectReport = () => {
    setComment(
      buildRejectionDraft(
        outBreakdown.rejectedRows.map((row) => ({
          description: row.e.description,
          date: row.e.date,
          comment: row.item.review_comment,
        })),
      ),
    );
    setIsRejectOpen(true);
  };

  const handleReject = async () => {
    // Só espaços não é motivo: o banco recusaria e o usuário veria erro em vez do aviso.
    if (!comment.trim()) return;
    await run(
      () => approveReport.mutateAsync({ reportId: id!, decision: 'rejected', comment: comment.trim() }),
      () => {
        setIsRejectOpen(false);
        setComment('');
      }
    );
  };

  const handleMarkPaid = () => run(() => markAsPaid.mutateAsync(id!), () => setIsPaidOpen(false));

  const handleRemoveExpense = async () => {
    if (!removeTarget) return;
    await run(
      () => removeExpense.mutateAsync({ reportId: id!, expenseId: removeTarget.id }),
      () => setRemoveTarget(null)
    );
  };

  // Comprovante abre num diálogo na própria tela: o aprovador não perde o lugar.
  const openReceipt = (e: ReportExpense) => {
    if (e.receipt_path) setReceiptTarget({ path: e.receipt_path, title: e.description });
  };

  const buildExportable = (): ExportableReport | null => {
    if (!report) return null;
    // Arquivo com os mesmos números da tela: nota e reembolsável lado a lado, e o
    // motivo de cada linha que não entra (ou entra só em parte) no reembolso.
    const expenses = rows.map((row) => ({
      date: row.e.date,
      description: row.e.description,
      category: row.e.category?.name ?? null,
      costCenter: row.e.cost_center?.name ?? null,
      paymentMethod: row.e.payment_method ?? 'other',
      amountCents: row.amount,
      reimbursableCents: row.reimb,
      situation: row.rejected
        ? ('rejected' as const)
        : row.notReimbursable
          ? ('not_reimbursable' as const)
          : row.capped
            ? ('capped' as const)
            : ('ok' as const),
      currency: row.e.currency ?? 'BRL',
    }));
    return {
      title: report.title,
      authorName: report.user?.full_name ?? null,
      status: report.status,
      startDate: r?.start_date ?? null,
      endDate: r?.end_date ?? null,
      totalCents,
      reimbursableCents: reimbursableTotal,
      breakdown: {
        rejectedCents: outBreakdown.rejected,
        cappedCents: outBreakdown.capped,
        notReimbursableCents: outBreakdown.notReimb,
      },
      expenses,
    };
  };

  const handleExportCsv = async () => {
    const exportable = buildExportable();
    if (!exportable) return;
    try {
      const mod = await import('@/lib/exportReport');
      mod.downloadReportCsv(exportable);
      toast.success('CSV gerado!');
    } catch {
      toast.error('Erro ao gerar CSV');
    }
  };

  const handleExportXlsx = async () => {
    const exportable = buildExportable();
    if (!exportable) return;
    try {
      const mod = await import('@/lib/exportReport');
      mod.downloadReportXlsx(exportable);
      toast.success('Excel gerado!');
    } catch {
      toast.error('Erro ao gerar Excel');
    }
  };

  const handleExportPdf = async () => {
    const exportable = buildExportable();
    if (!exportable) return;
    try {
      // Sprint 3 — dynamic import: jsPDF é pesado (~200KB), não entra no chunk inicial.
      const mod = await import('@/lib/exportReportPdf');
      mod.downloadReportPdf(exportable);
      toast.success('PDF gerado!');
    } catch (err) {
      console.error('[exportReportPdf] erro', err);
      toast.error('Erro ao gerar PDF');
    }
  };

  if (isLoading) {
    return (
      <AppShell>
        <Skeleton className="h-8 w-64 mb-4" />
        <Skeleton className="h-64 w-full" />
      </AppShell>
    );
  }

  // Falha de rede/banco não é "não encontrado": oferece tentar de novo.
  if (!report && isError) {
    return (
      <AppShell>
        <LoadError onRetry={() => refetch()} />
      </AppShell>
    );
  }

  if (!report) {
    return (
      <AppShell>
        <EmptyState
          icon={<Receipt className="h-6 w-6" />}
          title="Relatório não encontrado"
          action={<Button onClick={() => navigate('/app/reports')}>Voltar</Button>}
        />
      </AppShell>
    );
  }

  const returnedAtLabel = r?.returned_at
    ? new Intl.DateTimeFormat('pt-BR').format(new Date(r.returned_at))
    : null;

  const actionSize = 'h-11 lg:h-9';

  // Pago: o card de valor passa a dizer quando foi reembolsado.
  const paidEvent = [...(events ?? [])].reverse().find((ev) => ev.event_type === 'paid');
  const paidAtIso = report.status === 'paid' ? paidEvent?.created_at ?? report.updated_at : null;
  const paidAtLabel = paidAtIso ? new Intl.DateTimeFormat('pt-BR').format(new Date(paidAtIso)) : null;

  const timeline = buildTimeline(events ?? [], (report.approvals ?? []) as ReportApproval[]);

  // Motivo do bloqueio dos botões de decisão — sempre escrito, não só no hover.
  const pendingReview = totalExpenses - reviewedCount;
  const approveBlockReason = !canApprove
    ? null
    : totalExpenses === 0
      ? 'O relatório não tem despesas.'
      : !allReviewed
        ? `Revise ${pendingReview === 1 ? 'a despesa que falta' : `as ${pendingReview} despesas que faltam`} (${reviewedCount} de ${totalExpenses}) para aprovar ou reprovar.`
        : hasRejected
          ? 'Há despesa reprovada: para devolver, use "Reprovar relatório".'
          : null;
  const rejectBlocked = !allReviewed;
  const disabledLook = 'disabled:pointer-events-auto disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <AppShell>
      <div className="mb-4">
        <Button variant="ghost" size="sm" onClick={() => navigate('/app/reports')} className={cn('gap-2', actionSize)}>
          <ArrowLeft className="h-4 w-4" />
          Voltar
        </Button>
      </div>

      <PageHeader
        title={report.title}
        description={(() => {
          if (!report.user?.full_name) return undefined;
          const range = r?.start_date && r?.end_date
            ? ` • ${format(parseISO(r.start_date), 'dd MMM', { locale: ptBR })} - ${format(parseISO(r.end_date), 'dd MMM yyyy', { locale: ptBR })}`
            : '';
          return `Por ${report.user.full_name}${range}`;
        })()}
      />

      {/* Devolvido pelo gestor — autor e gestor veem o mesmo motivo. */}
      {isReturned && (
        <Alert className="mb-4 border-destructive/60 bg-destructive/10 text-foreground" data-testid="returned-banner">
          <Undo2 className="h-4 w-4 !text-destructive" />
          <AlertTitle>Relatório devolvido</AlertTitle>
          <AlertDescription className={WRAP}>
            Devolvido pelo gestor{returnedAtLabel ? ` em ${returnedAtLabel}` : ''}: {(r?.last_rejection_comment ?? '').trim().replace(/[.!?…]+$/, '')}.
            {' '}Corrija as despesas e envie de novo.
          </AlertDescription>
        </Alert>
      )}

      {/* Status and Actions Bar */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center gap-3">
          <ReportStatusBadge report={report} />
          {r?.submitted_late && (
            <Badge variant="outline" className="border-amber-500 text-amber-600">
              <Clock className="mr-1 h-3 w-3" />
              Enviado com atraso
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button
              variant="outline"
              onClick={() => setIsPhotosOpen(true)}
              disabled={busy}
              className={cn('gap-2', actionSize)}
              data-testid="report-send-photos-btn"
            >
              <Images className="h-4 w-4" />
              <span className="hidden sm:inline">Enviar fotos das notas</span>
              <span className="sm:hidden">Fotos</span>
            </Button>
          )}
          {canEdit && (
            <Button
              variant="outline"
              onClick={() => setIsAddExpensesOpen(true)}
              disabled={busy}
              className={cn('gap-2', actionSize)}
              data-testid="add-expenses-btn"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">Adicionar despesas</span>
              <span className="sm:hidden">Adicionar</span>
            </Button>
          )}
          {canEdit && (
            <Button
              onClick={() => setIsSubmitOpen(true)}
              disabled={!items.length || busy}
              className={cn('gap-2', actionSize)}
            >
              {submitReport.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              <span className="hidden sm:inline">{isReturned ? 'Reenviar para aprovação' : 'Enviar para aprovação'}</span>
              <span className="sm:hidden">{isReturned ? 'Reenviar' : 'Enviar'}</span>
            </Button>
          )}
          {canApprove && (
            <>
              <Button
                variant="outline"
                onClick={openRejectReport}
                className={cn('gap-2', actionSize, disabledLook)}
                disabled={rejectBlocked || busy}
                aria-describedby={rejectBlocked && approveBlockReason ? 'approve-block-reason' : undefined}
              >
                <XCircle className="h-4 w-4 text-destructive" />
                {hasRejected ? 'Reprovar relatório' : 'Reprovar'}
              </Button>
              <Button
                onClick={() => {
                  setComment('');
                  setIsApproveOpen(true);
                }}
                className={cn('gap-2', actionSize, disabledLook)}
                disabled={!allReviewed || hasRejected || busy}
                aria-describedby={approveBlockReason ? 'approve-block-reason' : undefined}
              >
                {approveReport.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Aprovar relatório
              </Button>
            </>
          )}
          {canMarkPaid && (
            <Button onClick={() => setIsPaidOpen(true)} className={cn('gap-2', actionSize)} disabled={busy}>
              {markAsPaid.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
              Marcar como pago
            </Button>
          )}

          {/* Sprint 2 — GAP-G009/G011: Mais ações (export + histórico) */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" className={cn('gap-2 min-w-11', actionSize)} aria-label="Mais ações">
                <MoreHorizontal className="h-4 w-4" />
                <span className="hidden sm:inline">Mais ações</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel>Exportar</DropdownMenuLabel>
              <DropdownMenuItem onClick={handleExportCsv}>
                <Download className="mr-2 h-4 w-4" />
                Baixar em CSV
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleExportXlsx}>
                <FileSpreadsheet className="mr-2 h-4 w-4" />
                Baixar em Excel (.xlsx)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleExportPdf}>
                <FileText className="mr-2 h-4 w-4" />
                Baixar em PDF
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setIsHistoryOpen(true)}>
                <History className="mr-2 h-4 w-4" />
                Exibir histórico
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {approveBlockReason && (
          <p
            id="approve-block-reason"
            className="flex w-full items-start gap-1.5 text-sm text-muted-foreground"
          >
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            {approveBlockReason}
          </p>
        )}
      </div>

      {/* KPIs (GAP-G014) — o que se paga é o valor a reembolsar, não o lançado. */}
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Card className="col-span-2 min-w-0 lg:col-span-1">
          <CardContent className="p-4">
            <p className="o2-eyebrow" data-testid="reimb-label">
              {paidAtLabel ? `Reembolsado em ${paidAtLabel}` : 'A reembolsar'}
            </p>
            <p className="o2-display tabular-nums text-2xl sm:text-3xl text-foreground">
              {formatCurrency(reimbursableTotal)}
            </p>
            <OutOfReimbursement total={notReimbursedTotal} breakdown={outBreakdown} foodDailyLimit={foodDailyLimit} />
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardContent className="p-4">
            <p className="o2-eyebrow">Total lançado</p>
            <p className="o2-num text-base sm:text-xl font-semibold">{formatCurrency(totalCents)}</p>
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardContent className="p-4">
            <p className="o2-eyebrow">Despesas</p>
            <p className="o2-num text-base sm:text-xl font-semibold">{items.length}</p>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Expenses List */}
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <Card className="min-w-0">
            <CardHeader className="pb-3">
              <CardTitle className="text-base sm:text-lg">Despesas</CardTitle>
              <CardDescription>{plural(items.length, 'despesa', 'despesas')}</CardDescription>
            </CardHeader>
            <CardContent className="min-w-0">
              {!items.length ? (
                <EmptyState
                  icon={<Receipt className="h-6 w-6" />}
                  title="Nenhuma despesa"
                  description="Adicione despesas pela página de despesas."
                  className="py-8"
                />
              ) : isMobile ? (
                // Mobile: lista de cards — valor, status e ações sempre visíveis.
                <ul className="space-y-3">
                  {rows.map((row) => (
                    <li
                      key={row.item.id}
                      className={cn(
                        'min-w-0 space-y-2 rounded-lg border p-3 transition-colors',
                        row.item.review_decision === 'approved' && 'border-green-500/40 bg-green-500/5',
                        row.item.review_decision === 'rejected' && 'border-destructive/40 bg-destructive/5'
                      )}
                    >
                      {/* Descrição ocupa a largura toda; valor, status e ações vão na linha de baixo. */}
                      <div className="w-full min-w-0">
                        <p className={cn('font-sans font-medium line-clamp-2 break-words', WRAP)} title={row.e.description}>
                          {row.e.description}
                        </p>
                        <p className="o2-num text-[11px] text-muted-foreground">
                          {formatDate(row.e.date)} • {row.e.category?.name || 'Sem categoria'}
                        </p>
                      </div>

                      <PolicyBadges row={row} foodDailyLimit={foodDailyLimit} />

                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <AmountBlock row={row} align="left" />
                          {showReviewStatus && <ExpenseReviewBadge decision={row.item.review_decision} />}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {row.e.receipt_path ? (
                            <Button
                              variant="outline"
                              className="h-11 min-w-11 gap-1 px-3 text-xs"
                              onClick={() => openReceipt(row.e)}
                            >
                              <Paperclip className="h-4 w-4" />
                              Ver comprovante
                            </Button>
                          ) : canApprove ? (
                            <span className="flex h-11 items-center px-1 text-xs text-muted-foreground">Sem comprovante</span>
                          ) : null}
                          {canApprove && (
                            <>
                              <Button
                                variant={row.item.review_decision ? 'ghost' : 'outline'}
                                size="icon"
                                className="h-11 w-11 text-green-600 border-green-500/50 hover:bg-green-500/10"
                                onClick={() => handleApproveExpense(row.e.id)}
                                disabled={reviewExpense.isPending}
                                aria-label={row.item.review_decision ? 'Alterar para aprovada' : 'Aprovar despesa'}
                              >
                                <ThumbsUp className="h-4 w-4" />
                              </Button>
                              <Button
                                variant={row.item.review_decision ? 'ghost' : 'outline'}
                                size="icon"
                                className="h-11 w-11 text-destructive border-destructive/50 hover:bg-destructive/10"
                                onClick={() => handleOpenRejectExpense(row.e.id)}
                                disabled={reviewExpense.isPending}
                                aria-label={row.item.review_decision ? 'Alterar para reprovada' : 'Reprovar despesa'}
                              >
                                <ThumbsDown className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                          {canEdit && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-11 w-11"
                              onClick={() => setEditId(row.e.id)}
                              aria-label="Editar lançamento"
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                          )}
                          {canEdit && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-11 w-11 text-destructive"
                              onClick={() => setRemoveTarget(row.e)}
                              aria-label="Remover do relatório"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                      </div>

                      {row.item.review_decision === 'rejected' && row.item.review_comment && (
                        <Alert variant="destructive" className="mt-2">
                          <AlertTriangle className="h-4 w-4" />
                          <AlertDescription className={WRAP}>
                            <strong>Motivo:</strong> {row.item.review_comment}
                          </AlertDescription>
                        </Alert>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                // Desktop: tabela. min-w-0 no grid + overflow-x-auto garantem que nada
                // empurre a página; a descrição quebra e corta em 2 linhas.
                <div className="-mx-2 overflow-x-auto px-2">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-24 font-mono text-[11px] uppercase tracking-wider">Data</TableHead>
                        <TableHead className="font-mono text-[11px] uppercase tracking-wider">Descrição</TableHead>
                        <TableHead className="w-20 font-mono text-[11px] uppercase tracking-wider">Comprovante</TableHead>
                        <TableHead className="text-right font-mono text-[11px] uppercase tracking-wider">Valor</TableHead>
                        {(canApprove || showReviewStatus) && (
                          <TableHead className="text-center font-mono text-[11px] uppercase tracking-wider">Revisão</TableHead>
                        )}
                        {canEdit && <TableHead className="w-12"><span className="sr-only">Ações</span></TableHead>}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const colCount = 4 + (canApprove || showReviewStatus ? 1 : 0) + (canEdit ? 1 : 0);
                        return (
                          <React.Fragment key={row.item.id}>
                            <TableRow
                              className={cn(
                                row.item.review_decision === 'approved' && 'bg-green-500/5',
                                row.item.review_decision === 'rejected' && 'bg-destructive/5'
                              )}
                            >
                              <TableCell className="o2-num whitespace-nowrap align-top text-muted-foreground">
                                {formatDate(row.e.date)}
                              </TableCell>
                              <TableCell className="min-w-[160px] max-w-[320px] align-top">
                                <p className={cn('font-sans line-clamp-2', WRAP)} title={row.e.description}>
                                  {row.e.description}
                                </p>
                                <p className="text-xs text-muted-foreground">{row.e.category?.name || 'Sem categoria'}</p>
                                <PolicyBadges row={row} foodDailyLimit={foodDailyLimit} className="mt-1" />
                              </TableCell>
                              <TableCell className="align-top">
                                {row.e.receipt_path ? (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-8 gap-1 px-2 text-xs"
                                    onClick={() => openReceipt(row.e)}
                                    aria-label="Ver comprovante"
                                    title="Ver comprovante"
                                  >
                                    <Paperclip className="h-3.5 w-3.5" />
                                    Ver
                                  </Button>
                                ) : (
                                  <span className="text-xs text-muted-foreground">Sem</span>
                                )}
                              </TableCell>
                              <TableCell className="align-top text-right">
                                <AmountBlock row={row} />
                              </TableCell>
                              {(canApprove || showReviewStatus) && (
                                <TableCell className="align-top">
                                  <div className="flex flex-wrap items-center justify-center gap-1">
                                    {canApprove && !row.item.review_decision && (
                                      <>
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          className="h-8 gap-1 px-2 text-green-600 border-green-500/50 hover:bg-green-500/10"
                                          onClick={() => handleApproveExpense(row.e.id)}
                                          disabled={reviewExpense.isPending}
                                        >
                                          <ThumbsUp className="h-3 w-3" />
                                          Aprovar
                                        </Button>
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          className="h-8 gap-1 px-2 text-destructive border-destructive/50 hover:bg-destructive/10"
                                          onClick={() => handleOpenRejectExpense(row.e.id)}
                                          disabled={reviewExpense.isPending}
                                        >
                                          <ThumbsDown className="h-3 w-3" />
                                          Reprovar
                                        </Button>
                                      </>
                                    )}
                                    {row.item.review_decision && (
                                      <>
                                        <ExpenseReviewBadge decision={row.item.review_decision} />
                                        {canApprove && (
                                          <>
                                            <Button
                                              variant="ghost"
                                              size="icon"
                                              className="h-8 w-8"
                                              onClick={() => handleApproveExpense(row.e.id)}
                                              disabled={reviewExpense.isPending}
                                              aria-label="Alterar para aprovada"
                                              title="Alterar para aprovada"
                                            >
                                              <ThumbsUp className="h-3 w-3" />
                                            </Button>
                                            <Button
                                              variant="ghost"
                                              size="icon"
                                              className="h-8 w-8"
                                              onClick={() => handleOpenRejectExpense(row.e.id)}
                                              disabled={reviewExpense.isPending}
                                              aria-label="Alterar para reprovada"
                                              title="Alterar para reprovada"
                                            >
                                              <ThumbsDown className="h-3 w-3" />
                                            </Button>
                                          </>
                                        )}
                                      </>
                                    )}
                                    {!canApprove && !row.item.review_decision && showReviewStatus && (
                                      <span className="text-sm text-muted-foreground">—</span>
                                    )}
                                  </div>
                                </TableCell>
                              )}
                              {canEdit && (
                                <TableCell className="align-top">
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8"
                                    onClick={() => setEditId(row.e.id)}
                                    aria-label="Editar lançamento"
                                    title="Editar lançamento"
                                  >
                                    <Pencil className="h-4 w-4" />
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8 text-destructive"
                                    onClick={() => setRemoveTarget(row.e)}
                                    aria-label="Remover do relatório"
                                    title="Remover do relatório"
                                  >
                                    <Trash2 className="h-4 w-4" />
                                  </Button>
                                </TableCell>
                              )}
                            </TableRow>
                            {row.item.review_decision === 'rejected' && row.item.review_comment && (
                              <TableRow className="bg-destructive/5 hover:bg-destructive/5">
                                <TableCell colSpan={colCount} className="py-2">
                                  <div className={cn('flex items-start gap-2 pl-2 text-sm text-destructive', WRAP)}>
                                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                                    <span><strong>Motivo:</strong> {row.item.review_comment}</span>
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Histórico de aprovação — cada transição com autor e data. */}
          {timeline.length > 0 && (
            <Card className="min-w-0">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base sm:text-lg">
                  <MessageSquare className="h-5 w-5" />
                  Histórico de aprovação
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ol className="space-y-4" data-testid="approval-timeline">
                  {timeline.map((step) => {
                    const meta = STEP_META[step.kind];
                    return (
                      <li key={step.key} className="flex gap-4">
                        <div className={cn('mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full', meta.tone)}>
                          <meta.Icon className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="font-sans font-medium">
                            {step.kind === 'submitted' && step.resubmission ? 'Reenviado para aprovação' : meta.label}
                            {step.actor ? ` por ${step.actor}` : ''}
                          </p>
                          <p className="o2-num text-xs text-muted-foreground">
                            {new Date(step.at).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}
                          </p>
                          {step.comment && (
                            <p className={cn('mt-2 rounded-lg bg-muted p-3 text-sm', WRAP)}>
                              {step.kind === 'rejected' && <strong>Motivo: </strong>}
                              {step.comment}
                            </p>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </CardContent>
            </Card>
          )}
        </div>

        {/* Summary Sidebar */}
        <Card className="h-fit min-w-0">
          <CardHeader className="pb-3">
            <CardTitle className="text-base sm:text-lg">Resumo</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Status</span>
              <ReportStatusBadge report={report} />
            </div>
            <Separator />
            {canApprove && totalExpenses > 0 && (
              <>
                <div className="space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="flex items-center gap-1 text-muted-foreground">
                      <ListChecks className="h-4 w-4" />
                      Revisão
                    </span>
                    <span className={cn('o2-num', allReviewed && 'font-medium text-primary')}>
                      {reviewedCount} de {totalExpenses}
                    </span>
                  </div>
                  <Progress value={reviewProgress} className="h-2" />
                  {hasRejected && (
                    <p className="flex items-center gap-1 text-xs text-destructive">
                      <AlertTriangle className="h-3 w-3" />
                      Há despesas reprovadas
                    </p>
                  )}
                  {duplicateCount > 0 && <DuplicateSummary count={duplicateCount} />}
                </div>
                <Separator />
              </>
            )}
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Despesas</span>
              <span className="o2-num">{items.length}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className="text-muted-foreground">Total lançado</span>
              <span className="o2-num">{formatCurrency(totalCents)}</span>
            </div>
            <Separator />
            <div className="flex flex-wrap justify-between gap-2 text-lg font-semibold">
              <span>{paidAtLabel ? 'Reembolsado' : 'A reembolsar'}</span>
              <span className="o2-num">{formatCurrency(reimbursableTotal)}</span>
            </div>
            {paidAtLabel && (
              <p className="-mt-2 text-xs text-muted-foreground">Pago em {paidAtLabel}</p>
            )}
            {notReimbursedTotal > 0 && (
              <OutOfReimbursement total={notReimbursedTotal} breakdown={outBreakdown} foodDailyLimit={foodDailyLimit} />
            )}
          </CardContent>
        </Card>
      </div>

      {/* Submit Confirmation */}
      <ConfirmDialog
        open={isSubmitOpen}
        onOpenChange={setIsSubmitOpen}
        title={isReturned ? 'Reenviar para aprovação' : 'Enviar para aprovação'}
        description={`Enviar relatório com ${plural(items.length, 'despesa', 'despesas')}: ${formatCurrency(reimbursableTotal)} a reembolsar (${formatCurrency(totalCents)} lançados)?`}
        confirmLabel="Enviar"
        onConfirm={handleSubmit}
        isLoading={submitReport.isPending}
      />

      {/* Remover item — só desvincula; a despesa segue existindo. */}
      {canEdit && <QuickExpenseSheet open={isPhotosOpen} onOpenChange={setIsPhotosOpen} />}

      {canEdit && (
        <ExpenseFormDialog
          open={!!editId && !!editExpense}
          onOpenChange={(open) => !open && setEditId(null)}
          expense={editExpense}
        />
      )}

      {canEdit && id && (
        <AddExpensesToReportDialog
          reportId={id}
          reportTitle={report.title}
          open={isAddExpensesOpen}
          onOpenChange={setIsAddExpensesOpen}
        />
      )}

      <ConfirmDialog
        open={!!removeTarget}
        onOpenChange={(open) => !open && setRemoveTarget(null)}
        title="Remover do relatório"
        description={`Remover do relatório — a despesa continua em Despesas como avulsa.${removeTarget ? ` (${removeTarget.description.slice(0, 80)}${removeTarget.description.length > 80 ? '…' : ''}, ${formatCurrency(removeTarget.amount_cents, removeTarget.currency ?? undefined)})` : ''}`}
        confirmLabel="Remover do relatório"
        variant="destructive"
        onConfirm={handleRemoveExpense}
        isLoading={removeExpense.isPending}
      />

      {/* Approve Dialog */}
      <Dialog open={isApproveOpen} onOpenChange={setIsApproveOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Aprovar relatório</DialogTitle>
            <DialogDescription className={WRAP}>
              Aprovar "{report.title}" — {formatCurrency(reimbursableTotal)} a reembolsar ({formatCurrency(totalCents)} lançados)?
            </DialogDescription>
          </DialogHeader>
          {/* Última chance de conferir antes de aprovar: o banco não bloqueia duplicidade. */}
          {duplicateCount > 0 && <DuplicateSummary count={duplicateCount} />}
          <Textarea
            placeholder="Comentário (opcional)"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            className="min-h-[100px]"
          />
          <DialogFooter className="gap-2">
            <Button className="h-11 lg:h-10" variant="outline" onClick={() => setIsApproveOpen(false)} disabled={approveReport.isPending}>Cancelar</Button>
            <Button className="h-11 lg:h-10" onClick={handleApprove} disabled={approveReport.isPending}>
              {approveReport.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Aprovar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject Report Dialog */}
      <Dialog open={isRejectOpen} onOpenChange={setIsRejectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reprovar relatório</DialogTitle>
            <DialogDescription className={WRAP}>
              "{report.title}" volta para o autor como rascunho, com o seu motivo. Ele corrige e envia de novo.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            placeholder="Motivo da reprovação (obrigatório)"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            className="min-h-[100px]"
          />
          {!comment.trim() && (
            <p className="flex items-center gap-1 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              Informe o motivo da reprovação
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button className="h-11 lg:h-10" variant="outline" onClick={() => setIsRejectOpen(false)} disabled={approveReport.isPending}>Cancelar</Button>
            <Button className="h-11 lg:h-10" variant="destructive" onClick={handleReject} disabled={approveReport.isPending || !comment.trim()}>
              {approveReport.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Reprovar e devolver
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject Individual Expense Dialog */}
      <Dialog open={!!rejectExpenseId} onOpenChange={(open) => !open && setRejectExpenseId(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reprovar despesa</DialogTitle>
            <DialogDescription>Informe o motivo da reprovação desta despesa.</DialogDescription>
          </DialogHeader>
          <Textarea
            placeholder="Motivo da reprovação (obrigatório)"
            value={rejectExpenseComment}
            onChange={(e) => setRejectExpenseComment(e.target.value)}
            className="min-h-[100px]"
            autoFocus
          />
          {!rejectExpenseComment.trim() && (
            <p className="flex items-center gap-1 text-sm text-destructive">
              <AlertTriangle className="h-4 w-4" />
              O motivo é obrigatório
            </p>
          )}
          <DialogFooter className="gap-2">
            <Button className="h-11 lg:h-10" variant="outline" onClick={() => setRejectExpenseId(null)}>Cancelar</Button>
            <Button
              className="h-11 lg:h-10"
              variant="destructive"
              onClick={handleRejectExpense}
              disabled={reviewExpense.isPending || !rejectExpenseComment.trim()}
            >
              {reviewExpense.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Reprovar despesa
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Mark Paid Confirmation */}
      <ConfirmDialog
        open={isPaidOpen}
        onOpenChange={setIsPaidOpen}
        title="Marcar como pago"
        description={`Confirmar pagamento de ${formatCurrency(reimbursableTotal)} (valor a reembolsar)?`}
        confirmLabel="Confirmar pagamento"
        onConfirm={handleMarkPaid}
        isLoading={markAsPaid.isPending}
      >
        {/* Decisão 4: o admin vê para onde vai o dinheiro antes de confirmar. */}
        <PaymentDetails person={report.user} />
      </ConfirmDialog>

      <ReceiptPreviewDialog
        path={receiptTarget?.path ?? null}
        title={receiptTarget?.title}
        onOpenChange={(open) => !open && setReceiptTarget(null)}
      />

      {/* Report History (GAP-G011) */}
      <ReportHistory reportId={id!} open={isHistoryOpen} onOpenChange={setIsHistoryOpen} />
    </AppShell>
  );
}

function ExpenseReviewBadge({ decision }: { decision: string | null | undefined }) {
  if (!decision) return null;
  if (decision === 'approved') {
    return (
      <Badge className="gap-1 border-green-500/30 bg-green-500/20 text-green-700 dark:text-green-400">
        <ThumbsUp className="h-3 w-3" />
        Aprovada
      </Badge>
    );
  }
  return (
    <Badge className="gap-1 border-destructive/30 bg-destructive/20 text-destructive">
      <ThumbsDown className="h-3 w-3" />
      Reprovada
    </Badge>
  );
}

/** Resumo/diálogo de aprovação: quantos itens o banco marcou como possível duplicidade. */
function DuplicateSummary({ count }: { count: number }) {
  return (
    <p className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400" data-testid="possible-duplicate-summary">
      <Copy className="h-3 w-3 shrink-0" aria-hidden="true" />
      {count === 1
        ? '1 despesa com possível duplicidade — confira antes de aprovar.'
        : `${count} despesas com possível duplicidade — confira antes de aprovar.`}
    </p>
  );
}

/** Valor da linha: reembolso vs. lançado quando o teto cortou, e dias cobertos. */
function AmountBlock({ row, align = 'right' }: { row: Row; align?: 'left' | 'right' }) {
  const cur = row.e.currency ?? undefined;
  return (
    <div className={cn('max-w-[11rem] shrink-0', align === 'right' ? 'text-right' : 'text-left')}>
      {row.rejected ? (
        <>
          <p className="o2-num font-semibold text-muted-foreground line-through">{formatCurrency(row.amount, cur)}</p>
          <p className="text-[11px] text-destructive">Fora do reembolso</p>
        </>
      ) : row.capped && !row.notReimbursable ? (
        <>
          <p className="o2-num font-semibold">{formatCurrency(row.covered, cur)}</p>
          <p className="o2-num text-[11px] text-muted-foreground">
            Reembolso {formatCurrency(row.covered, cur)} de {formatCurrency(row.amount, cur)}
          </p>
        </>
      ) : (
        <p className="o2-num font-semibold">{formatCurrency(row.amount, cur)}</p>
      )}
      {row.notReimbursable && <p className="text-[11px] text-muted-foreground">Não reembolsável</p>}
      {row.foodDays > 1 && <p className="text-[11px] text-muted-foreground">cobre {row.foodDays} dias</p>}
    </div>
  );
}

/**
 * Selos de política. "Limitado ao teto" é uso normal da regra de alimentação —
 * selo neutro. Exceção (âmbar) fica só para evento/viagem. "Após o envio" marca
 * despesa lançada depois do envio do ciclo, aguardando o gestor.
 */
function PolicyBadges({
  row,
  foodDailyLimit,
  className,
}: {
  row: Row;
  foodDailyLimit: number | null;
  className?: string;
}) {
  const showCap = row.capped && !row.notReimbursable;
  if (!row.outReason && !row.latePending && !showCap && !row.possibleDuplicate && !row.receiptDateHint && !row.marmitaNote)
    return null;
  const teto = foodDailyLimit != null ? `é ${formatCurrency(foodDailyLimit)} por dia` : 'é diário';
  const capTip = `O teto de alimentação ${teto}${row.foodDays > 1 ? ` (× ${row.foodDays} dias)` : ''}. A nota foi de ${formatCurrency(row.amount)}; o reembolso é de ${formatCurrency(row.covered)}.`;
  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-1', className)}>
      {row.possibleDuplicate && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="outline"
              className="cursor-help gap-1 border-amber-500/50 text-xs text-amber-700 dark:text-amber-400"
              tabIndex={0}
              data-testid="possible-duplicate-badge"
            >
              <Copy className="h-3 w-3" aria-hidden="true" />
              {POSSIBLE_DUPLICATE_LABEL}
            </Badge>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">{row.duplicateHint}</TooltipContent>
        </Tooltip>
      )}
      {row.receiptDateHint && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge
              variant="outline"
              className="cursor-help gap-1 border-amber-500/50 text-xs text-amber-700 dark:text-amber-400"
              tabIndex={0}
              title={row.receiptDateHint}
              data-testid="receipt-date-mismatch-badge"
            >
              <CalendarX className="h-3 w-3" aria-hidden="true" />
              {RECEIPT_DATE_MISMATCH_LABEL}
            </Badge>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">{row.receiptDateHint}</TooltipContent>
        </Tooltip>
      )}
      {showCap && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="secondary" className="cursor-help gap-1 text-xs font-normal" tabIndex={0}>
              <Info className="h-3 w-3" aria-hidden="true" />
              Limitado ao teto
            </Badge>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">{capTip}</TooltipContent>
        </Tooltip>
      )}
      {row.marmitaNote && (
        <Badge variant="secondary" className={cn('max-w-full gap-1 text-left text-xs font-normal', WRAP)} data-testid="marmita-note">
          <Info className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="line-clamp-2">{row.marmitaNote}</span>
        </Badge>
      )}
      {row.outReason && (
        <Badge
          variant="outline"
          className={cn('max-w-full gap-1 border-amber-500/50 text-left text-xs text-amber-700 dark:text-amber-400', WRAP)}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="line-clamp-2">{row.outReason}</span>
        </Badge>
      )}
      {row.latePending && (
        <Badge variant="outline" className="gap-1 border-blue-500/50 text-xs text-blue-700 dark:text-blue-400">
          <Clock className="h-3 w-3" aria-hidden="true" />
          Após o envio — aguarda o gestor
        </Badge>
      )}
    </div>
  );
}

type StepKind = 'submitted' | 'rejected' | 'approved' | 'paid';
interface TimelineStep {
  key: string;
  kind: StepKind;
  at: string;
  actor: string | null;
  comment: string | null;
  resubmission?: boolean;
}

const STEP_META: Record<StepKind, { label: string; Icon: typeof Send; tone: string }> = {
  submitted: { label: 'Enviado para aprovação', Icon: Send, tone: 'bg-blue-500/15 text-blue-600' },
  rejected: { label: 'Devolvido ao autor', Icon: Undo2, tone: 'bg-destructive/20 text-destructive' },
  approved: { label: 'Aprovado', Icon: CheckCircle2, tone: 'bg-green-500/20 text-green-600' },
  paid: { label: 'Pago', Icon: Wallet, tone: 'bg-emerald-500/20 text-emerald-700' },
};

/**
 * Trilha do relatório: as transições vêm de `report_events` (autor e data de cada
 * uma); o motivo da devolução/comentário da aprovação vem de `report_approvals`,
 * casado pela decisão mais próxima no tempo. Sem eventos (legado), cai nas aprovações.
 */
function buildTimeline(events: ReportEvent[], approvals: ReportApproval[]): TimelineStep[] {
  const used = new Set<string>();
  const matchApproval = (decision: 'approved' | 'rejected', at: string) => {
    const t = new Date(at).getTime();
    let best: ReportApproval | null = null;
    let bestDiff = Infinity;
    for (const a of approvals) {
      if (a.decision !== decision || used.has(a.id)) continue;
      const diff = Math.abs(new Date(a.decided_at).getTime() - t);
      if (diff < bestDiff) {
        best = a;
        bestDiff = diff;
      }
    }
    // Mesma transação no banco: segundos de diferença, no máximo.
    if (best && bestDiff <= 5 * 60 * 1000) {
      used.add(best.id);
      return best;
    }
    return null;
  };

  const steps: TimelineStep[] = [];
  let submittedBefore = false;
  for (const ev of events) {
    if (!['submitted', 'rejected', 'approved', 'paid'].includes(ev.event_type)) continue;
    const kind = ev.event_type as StepKind;
    const approval = kind === 'approved' || kind === 'rejected' ? matchApproval(kind, ev.created_at) : null;
    steps.push({
      key: ev.id,
      kind,
      at: ev.created_at,
      actor: ev.actor?.full_name ?? approval?.approver?.full_name ?? null,
      comment: approval?.comment?.trim() || null,
      resubmission: kind === 'submitted' && submittedBefore,
    });
    if (kind === 'submitted') submittedBefore = true;
  }
  // Decisões sem evento correspondente (dados antigos) entram pela tabela de aprovações.
  for (const a of approvals) {
    if (used.has(a.id)) continue;
    steps.push({
      key: a.id,
      kind: a.decision,
      at: a.decided_at,
      actor: a.approver?.full_name ?? null,
      comment: a.comment?.trim() || null,
    });
  }
  return steps.sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime());
}

/** "R$ X fora do reembolso" com o motivo de cada parcela. */
function OutOfReimbursement({
  total,
  breakdown,
  foodDailyLimit,
}: {
  total: number;
  breakdown: { rejected: number; capped: number; notReimb: number; rejectedRows: Row[] };
  foodDailyLimit: number | null;
}) {
  if (total <= 0) return null;
  return (
    <div className="mt-1 space-y-1 text-xs text-muted-foreground" data-testid="out-of-reimbursement">
      <p>
        <span className="o2-num font-medium text-foreground">{formatCurrency(total)}</span> fora do reembolso
      </p>
      <ul className="space-y-0.5">
        {breakdown.rejectedRows.map((row) => (
          <li key={row.item.id} className={WRAP}>
            <span className="o2-num">{formatCurrency(row.amount)}</span> reprovado —{' '}
            <span className="text-foreground">{row.e.description}</span>
            {row.item.review_comment ? `: ${row.item.review_comment}` : ''}
          </li>
        ))}
        {breakdown.capped > 0 && (
          <li>
            <span className="o2-num">{formatCurrency(breakdown.capped)}</span> acima do teto de alimentação
            {foodDailyLimit != null ? ` (${formatCurrency(foodDailyLimit)}/dia)` : ''}
          </li>
        )}
        {breakdown.notReimb > 0 && (
          <li>
            <span className="o2-num">{formatCurrency(breakdown.notReimb)}</span> em despesas não reembolsáveis
          </li>
        )}
      </ul>
    </div>
  );
}
