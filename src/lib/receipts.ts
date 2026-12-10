import { supabase } from '@/integrations/supabase/client';

/**
 * Sobe o comprovante e grava o caminho na despesa. O caminho segue a policy do
 * bucket `receipts`: org/usuário/relatório/despesa/arquivo.
 */
export async function attachReceipt(opts: {
  file: File;
  orgId: string;
  userId: string;
  reportId: string | null | undefined;
  expenseId: string;
  /** Data lida da nota (YYYY-MM-DD), para o gestor ver se difere do dia da despesa. */
  receiptDate?: string | null;
  /** Nota de marmitas: valor total da nota, gravado junto com o hash (o banco limita o uso por ele). */
  noteCents?: number | null;
}): Promise<string> {
  const ext = opts.file.name.split('.').pop() || 'jpg';
  const path = `${opts.orgId}/${opts.userId}/${opts.reportId || 'unassigned'}/${opts.expenseId}/${Date.now()}.${ext}`;
  const { error: uploadError } = await supabase.storage.from('receipts').upload(path, opts.file);
  if (uploadError) throw uploadError;
  const base = {
    receipt_path: path,
    receipt_hash: await receiptHash(opts.file),
    ...(opts.noteCents ? { note_cents: opts.noteCents } : {}),
  };
  const fields = opts.receiptDate ? { ...base, receipt_date: opts.receiptDate } : base;
  let { error: updateError } = await supabase.from('expenses').update(fields).eq('id', opts.expenseId);
  // Banco ainda sem a coluna receipt_date (front publicado antes da migration): grava
  // o comprovante sem ela em vez de dar o anexo como perdido.
  if (updateError && 'receipt_date' in fields && /receipt_date/.test(updateError.message ?? '')) {
    ({ error: updateError } = await supabase.from('expenses').update(base).eq('id', opts.expenseId));
  }
  if (updateError) throw updateError;
  return path;
}

/**
 * Confere se o arquivo é mesmo um comprovante legível: imagem que o navegador
 * decodifica ou PDF com assinatura %PDF. Extensão .png com texto dentro passava
 * como comprovante, virava imagem quebrada e o OCR respondia 500.
 * Devolve a mensagem de erro, ou null se estiver ok.
 */
export async function receiptFileProblem(file: File): Promise<string | null> {
  if (file.size === 0) return 'O arquivo está vazio.';
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    return String.fromCharCode(...head).startsWith('%PDF') ? null : 'O PDF parece corrompido.';
  }
  if (!file.type.startsWith('image/')) return 'Envie uma foto (JPG, PNG, HEIC) ou um PDF.';
  try {
    const bitmap = await createImageBitmap(file);
    bitmap.close();
    return null;
  } catch {
    return 'Não consegui abrir essa imagem. Tire a foto de novo ou envie outro arquivo.';
  }
}

/** SHA-256 do arquivo, em hex. O banco bloqueia o mesmo comprovante em duas despesas. */
export async function receiptHash(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
