import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from 'sonner';
import { possibleDuplicateWarning } from '@/lib/possibleDuplicate';

export interface ExpenseReport {
  id: string;
  title: string;
  status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'paid';
  /** Período do relatório: o form avisa quando a data editada sai dele. */
  start_date?: string | null;
  end_date?: string | null;
}

export interface Expense {
  id: string;
  org_id: string;
  user_id: string;
  date: string;
  description: string;
  category_id: string | null;
  amount_cents: number;
  currency: string;
  payment_method: 'personal_card' | 'corporate_card' | 'cash' | 'other';
  is_reimbursable: boolean;
  status: 'draft' | 'submitted' | 'approved' | 'rejected' | 'paid';
  receipt_path: string | null;
  notes: string | null;
  cost_center_id: string | null;
  project_id: string | null;
  is_out_of_policy: boolean;
  is_event: boolean;
  distance_km: number | null;
  /** Valor que será reembolsado (teto de alimentação pode reduzir). */
  reimbursable_cents: number | null;
  /** Dias cobertos por uma nota de alimentação (marmitas do mês > 1). */
  food_days: number;
  /** 'pending' = lançada depois do envio do ciclo, aguardando o gestor. */
  late_decision: 'pending' | 'this_month' | 'next_month' | null;
  created_at: string;
  updated_at: string;
  category?: { name: string } | null;
  cost_center?: { name: string; code: string | null } | null;
  project?: { name: string; code: string | null } | null;
  report?: ExpenseReport | null;
  /** Dono da despesa — o admin vê as da empresa inteira. */
  owner?: { full_name: string | null } | null;
  receipt_hash?: string | null;
  note_cents?: number | null;
  /** Despesa mais antiga do mesmo usuário com mesma data+valor+categoria (o banco calcula). */
  possible_duplicate_of?: string | null;
}

export interface ExpenseInput {
  date: string;
  description: string;
  category_id?: string | null;
  amount_cents: number;
  currency?: string;
  payment_method: 'personal_card' | 'corporate_card' | 'cash' | 'other';
  is_reimbursable: boolean;
  receipt_path?: string | null;
  notes?: string | null;
  cost_center_id?: string | null;
  project_id?: string | null;
  is_event?: boolean;
  distance_km?: number | null;
  food_days?: number;
  receipt_hash?: string | null;
  /** Valor total da nota de marmitas (o amount_cents é o lançado). */
  note_cents?: number | null;
}

export type ExpenseTab = 'all' | 'loose' | 'open' | 'submitted' | 'approved' | 'rejected' | 'paid' | 'exceptions';

export interface ExpenseFilters {
  tab?: ExpenseTab;
  startDate?: string;
  endDate?: string;
  search?: string;
  categoryId?: string;
  paymentMethod?: string;
  isReimbursable?: boolean | null;
  costCenterId?: string;
  projectId?: string;
}

// Helper to determine which tab an expense belongs to
export function getExpenseTab(expense: Expense): ExpenseTab {
  const report = expense.report;
  
  // Pagas: report.status == 'paid' OR expense.status == 'paid'
  if (report?.status === 'paid' || expense.status === 'paid') {
    return 'paid';
  }
  
  // Reprovadas: report.status == 'rejected' OR expense.status == 'rejected'
  if (report?.status === 'rejected' || expense.status === 'rejected') {
    return 'rejected';
  }
  
  // Aprovadas: report.status == 'approved' OR expense.status == 'approved'
  if (report?.status === 'approved' || expense.status === 'approved') {
    return 'approved';
  }
  
  // Enviadas: report.status == 'submitted' OR expense.status == 'submitted'
  if (report?.status === 'submitted' || expense.status === 'submitted') {
    return 'submitted';
  }
  
  // Abertas: report != null AND report.status == 'draft' AND expense.status == 'draft'
  if (report && report.status === 'draft' && expense.status === 'draft') {
    return 'open';
  }
  
  // Avulsas: report == null AND status == 'draft'
  if (!report && expense.status === 'draft') {
    return 'loose';
  }
  
  return 'all';
}

export function useExpenses(filters?: ExpenseFilters) {
  const { profile } = useAuth();

  return useQuery({
    queryKey: ['expenses', filters],
    queryFn: async () => {
      // First, fetch expenses with their related data
      let query = supabase
        .from('expenses')
        .select(`
          *,
          owner:profiles!user_id(full_name),
          category:expense_categories(name),
          cost_center:cost_centers(name, code),
          project:projects(name, code)
        `)
        .order('date', { ascending: false });

      if (filters?.startDate) {
        query = query.gte('date', filters.startDate);
      }
      if (filters?.endDate) {
        query = query.lte('date', filters.endDate);
      }
      if (filters?.search) {
        query = query.ilike('description', `%${filters.search}%`);
      }
      if (filters?.categoryId) {
        query = query.eq('category_id', filters.categoryId);
      }
      if (filters?.paymentMethod) {
        // B9: tipar via union do schema gerado em vez de `as any`.
        query = query.eq(
          'payment_method',
          filters.paymentMethod as Expense['payment_method']
        );
      }
      if (filters?.isReimbursable !== null && filters?.isReimbursable !== undefined) {
        query = query.eq('is_reimbursable', filters.isReimbursable);
      }
      if (filters?.costCenterId) {
        query = query.eq('cost_center_id', filters.costCenterId);
      }
      if (filters?.projectId) {
        query = query.eq('project_id', filters.projectId);
      }

      const { data: expenses, error } = await query;
      if (error) throw error;

      // Fetch report_items to get report linkage
      const expenseIds = expenses?.map(e => e.id) || [];
      
      let reportItems: { expense_id: string; report_id: string }[] = [];
      if (expenseIds.length > 0) {
        const { data: items, error: itemsError } = await supabase
          .from('report_items')
          .select('expense_id, report_id')
          .in('expense_id', expenseIds);
        
        if (itemsError) throw itemsError;
        reportItems = items || [];
      }

      // Fetch reports for linked expenses
      const reportIds = [...new Set(reportItems.map(ri => ri.report_id))];
      let reports: { id: string; title: string; status: string; start_date: string | null; end_date: string | null }[] = [];
      
      if (reportIds.length > 0) {
        const { data: reportsData, error: reportsError } = await supabase
          .from('reports')
          .select('id, title, status, start_date, end_date')
          .in('id', reportIds);
        
        if (reportsError) throw reportsError;
        reports = reportsData || [];
      }

      // Build report lookup maps
      const expenseToReport = new Map<string, string>();
      reportItems.forEach(ri => {
        expenseToReport.set(ri.expense_id, ri.report_id);
      });

      const reportMap = new Map<string, ExpenseReport>();
      reports.forEach(r => {
        reportMap.set(r.id, { 
          id: r.id, 
          title: r.title, 
          status: r.status as ExpenseReport['status'],
          start_date: r.start_date,
          end_date: r.end_date,
        });
      });

      // Combine expenses with report data
      const enrichedExpenses: Expense[] = (expenses || []).map(expense => {
        const reportId = expenseToReport.get(expense.id);
        const report = reportId ? reportMap.get(reportId) : null;
        
        return {
          ...expense,
          report: report || null,
        } as Expense;
      });

      // Apply tab filter
      // "exceptions" é transversal (is_out_of_policy coexiste com qualquer status),
      // então não passa por getExpenseTab.
      if (filters?.tab === 'exceptions') {
        return enrichedExpenses.filter(expense => expense.is_out_of_policy);
      }
      if (filters?.tab && filters.tab !== 'all') {
        return enrichedExpenses.filter(expense => getExpenseTab(expense) === filters.tab);
      }

      return enrichedExpenses;
    },
    enabled: !!profile?.org_id,
  });
}

export function useExpenseCounts() {
  const { profile } = useAuth();

  return useQuery({
    queryKey: ['expense-counts'],
    queryFn: async () => {
      // Fetch all expenses
      const { data: expenses, error } = await supabase
        .from('expenses')
        .select('id, status, is_out_of_policy');
      
      if (error) throw error;

      const expenseIds = expenses?.map(e => e.id) || [];
      
      // Fetch report_items
      let reportItems: { expense_id: string; report_id: string }[] = [];
      if (expenseIds.length > 0) {
        const { data: items, error: itemsError } = await supabase
          .from('report_items')
          .select('expense_id, report_id')
          .in('expense_id', expenseIds);
        
        if (itemsError) throw itemsError;
        reportItems = items || [];
      }

      // Fetch reports
      const reportIds = [...new Set(reportItems.map(ri => ri.report_id))];
      let reports: { id: string; status: string }[] = [];
      
      if (reportIds.length > 0) {
        const { data: reportsData, error: reportsError } = await supabase
          .from('reports')
          .select('id, status')
          .in('id', reportIds);
        
        if (reportsError) throw reportsError;
        reports = reportsData || [];
      }

      // Build maps
      const expenseToReport = new Map<string, string>();
      reportItems.forEach(ri => {
        expenseToReport.set(ri.expense_id, ri.report_id);
      });

      const reportMap = new Map<string, { status: string }>();
      reports.forEach(r => {
        reportMap.set(r.id, { status: r.status });
      });

      // Count by tab
      const counts: Record<ExpenseTab, number> = {
        all: 0,
        loose: 0,
        open: 0,
        submitted: 0,
        approved: 0,
        rejected: 0,
        paid: 0,
        exceptions: 0,
      };

      (expenses || []).forEach(expense => {
        const reportId = expenseToReport.get(expense.id);
        const report = reportId ? reportMap.get(reportId) : null;
        
        const enriched = {
          ...expense,
          report: report ? { id: reportId!, title: '', status: report.status } : null,
        } as Expense;
        
        const tab = getExpenseTab(enriched);
        counts.all++;
        if (tab !== 'all') {
          counts[tab]++;
        }
        if (expense.is_out_of_policy) {
          counts.exceptions++;
        }
      });

      return counts;
    },
    enabled: !!profile?.org_id,
  });
}

export function useExpense(id: string) {
  return useQuery({
    queryKey: ['expense', id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('expenses')
        .select('*, category:expense_categories(name), cost_center:cost_centers(name, code), project:projects(name, code)')
        .eq('id', id)
        .single();
      if (error) throw error;
      return data as Expense;
    },
    enabled: !!id,
  });
}

export function useCreateExpense() {
  const queryClient = useQueryClient();
  const { profile } = useAuth();

  return useMutation({
    mutationFn: async (input: ExpenseInput) => {
      const { data, error } = await supabase
        .from('expenses')
        .insert({
          ...input,
          org_id: profile!.org_id!,
          user_id: profile!.id,
          status: 'draft',
        })
        .select()
        .single();
      if (error) throw error;
      return data;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      queryClient.invalidateQueries({ queryKey: ['expense-counts'] });
      // O trigger também marca o INSERT direto: avisa em vez do sucesso simples.
      if (data?.possible_duplicate_of) toast.warning(possibleDuplicateWarning(data), { duration: 10000 });
      else toast.success('Despesa criada com sucesso!');
    },
    onError: (error) => {
      toast.error('Erro ao criar despesa: ' + error.message);
    },
  });
}

export function useUpdateExpense() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, ...input }: ExpenseInput & { id: string }) => {
      const { data, error } = await supabase
        .from('expenses')
        .update(input)
        .eq('id', id)
        .select()
        .single();
      if (error) throw error;
      return data;
    },
    onSuccess: (data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      queryClient.invalidateQueries({ queryKey: ['expense-counts'] });
      queryClient.invalidateQueries({ queryKey: ['expense', variables.id] });
      queryClient.invalidateQueries({ queryKey: ['report'] });
      // Editar data, valor ou categoria recalcula a duplicidade no banco.
      if (data?.possible_duplicate_of) toast.warning(possibleDuplicateWarning(data), { duration: 10000 });
      else toast.success('Despesa atualizada!');
    },
    onError: (error) => {
      toast.error('Erro ao atualizar despesa: ' + error.message);
    },
  });
}

export function useDeleteExpense() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from('expenses').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      queryClient.invalidateQueries({ queryKey: ['expense-counts'] });
      toast.success('Despesa excluída!');
    },
    onError: (error) => {
      toast.error('Erro ao excluir despesa: ' + error.message);
    },
  });
}

export function useDeleteExpenses() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (ids: string[]) => {
      // A RLS ignora em silêncio o que não pode ser excluído (0 linhas, sem erro);
      // o select devolve o que saiu de fato para o aviso não mentir.
      const { data, error } = await supabase.from('expenses').delete().in('id', ids).select('id');
      if (error) throw error;
      return { deleted: data?.length ?? 0, requested: ids.length };
    },
    onSuccess: ({ deleted, requested }) => {
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      queryClient.invalidateQueries({ queryKey: ['expense-counts'] });
      queryClient.invalidateQueries({ queryKey: ['reports'] });
      if (deleted === requested) toast.success('Despesas excluídas!');
      else if (deleted === 0) toast.error('Nenhuma despesa foi excluída. Só rascunhos seus podem ser excluídos.');
      else toast.warning(`${deleted} de ${requested} despesas excluídas. As demais não podem ser excluídas.`);
    },
    onError: (error) => {
      toast.error('Erro ao excluir despesas: ' + error.message);
    },
  });
}

export function useCategories() {
  const { profile } = useAuth();

  return useQuery({
    queryKey: ['categories'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('expense_categories')
        .select('*')
        .order('name');
      if (error) throw error;
      return data;
    },
    enabled: !!profile?.org_id,
  });
}

// Só ativos: chave igual à de useActiveCostCenters (usePolicy). Com ['cost-centers'] puro
// ela colidia com a lista completa de Configurações e escondia os inativos de lá.
export function useCostCenters() {
  const { profile } = useAuth();

  return useQuery({
    queryKey: ['cost-centers', 'active'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('cost_centers')
        .select('*')
        .eq('is_active', true)
        .order('name');
      if (error) throw error;
      return data;
    },
    enabled: !!profile?.org_id,
  });
}

// Só ativos: mesma chave de useActiveProjects (ver useCostCenters acima).
export function useProjects() {
  const { profile } = useAuth();

  return useQuery({
    queryKey: ['projects', 'active'],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('projects')
        .select('*')
        .eq('is_active', true)
        .order('name');
      if (error) throw error;
      return data;
    },
    enabled: !!profile?.org_id,
  });
}
