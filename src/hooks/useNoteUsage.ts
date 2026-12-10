import { useQuery } from '@tanstack/react-query';
import { supabase } from '@/integrations/supabase/client';

/**
 * Quanto de uma nota de marmitas (mesma foto, pelo hash) já foi lançado em outros
 * meses. O banco aceita a mesma nota em outro ciclo até o valor dela; aqui o form
 * descobre o que sobra para lançar e já limita o valor.
 */
export function useNoteUsage(hash: string | null | undefined, excludeExpenseId?: string | null) {
  return useQuery({
    queryKey: ['note-usage', hash, excludeExpenseId ?? null],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('expenses')
        .select('id, date, amount_cents')
        .eq('receipt_hash', hash!)
        .neq('status', 'rejected');
      if (error) throw error;
      const uses = (data ?? []).filter((e) => e.id !== excludeExpenseId);
      return { usedCents: uses.reduce((s, e) => s + (e.amount_cents ?? 0), 0), uses };
    },
    enabled: !!hash,
  });
}
