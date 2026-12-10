import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerCloseButton,
} from '@/components/ui/drawer';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { DatePopover } from './DatePopover';
import { cn } from '@/lib/utils';
import { format, parseISO } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { CalendarIcon, Loader2, AlertTriangle } from 'lucide-react';
import {
  useCreateExpense,
  useUpdateExpense,
  Expense,
} from '@/hooks/useExpenses';
import { useActiveExpenseTypes, ExpenseType } from '@/hooks/useExpenseTypes';
import { forSector, groupBySector } from '@/lib/categoryGroups';
import { useExpensePolicy, useActiveCostCenters, useActiveProjects } from '@/hooks/usePolicy';
import { useDashboardContext, useCreateExpenseInReport, useReportForDate, cycleForDate, CurrentReport, DEFAULT_CYCLE_CUTOFF_DAY } from '@/hooks/useCurrentReport';
import { PAYMENT_METHOD_LABELS, formatCurrency, parseAmountToCents, parseDecimalBR, amountFieldError, endOfToday, minExpenseDate, formatAmountInput, MAX_EXPENSE_AGE_DAYS, marmitaNote, marmitaNoteLine, parseMarmitaDays, withMarmitaNote } from '@/lib/constants';
import { useFoodCapAmount } from '@/hooks/useFoodCapAmount';
import { useNoteUsage } from '@/hooks/useNoteUsage';
import { FoodCapHint } from './FoodCapHint';
import { MarmitaFields } from './MarmitaFields';
import { useIsMobile } from '@/hooks/use-mobile';
import { ReceiptUpload } from './ReceiptUpload';
import { ReceiptValidation } from './ReceiptValidation';
import { useAuth } from '@/contexts/AuthContext';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useValidateReceipt, receiptPolicyBlocks, readingReview, receiptDateNotice } from '@/hooks/useValidateReceipt';
import { attachReceipt, receiptFileProblem, receiptHash } from '@/lib/receipts';
import { convertHeicToJpeg } from '@/lib/convertHeic';
import { READ_WARN_BOX, READ_WARN_FIELD, READ_WARN_TEXT } from './readingWarning';

interface ExpenseFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  expense?: Expense | null;
  useCurrentReportFlow?: boolean;
}

// Distância em km digitada em pt-BR ("12,5", "1.234"), arredondada a 2 casas.
// parseFloat("1.234") dava 1,234 km e o reembolso saía mil vezes menor.
function parseKm(input: string): number {
  const km = parseDecimalBR(input);
  return Number.isNaN(km) ? NaN : Math.round(km * 100) / 100;
}

export function ExpenseFormDialog({
  open,
  onOpenChange,
  expense,
  useCurrentReportFlow = false,
}: ExpenseFormDialogProps) {
  const isMobile = useIsMobile();
  const { profile } = useAuth();
  const createExpense = useCreateExpense();
  const updateExpense = useUpdateExpense();
  const createExpenseInReport = useCreateExpenseInReport();
  const { data: categories } = useActiveExpenseTypes();
  const { data: policy } = useExpensePolicy();
  const queryClient = useQueryClient();
  const foodDailyLimit = (policy as { food_daily_limit_cents?: number | null } | undefined)?.food_daily_limit_cents ?? 3000;
  const { data: costCenters = [] } = useActiveCostCenters();
  const { data: projects = [] } = useActiveProjects();
  const { data: dashboardContext } = useDashboardContext();

  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<ExpenseType | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  // Hash da foto anexada: a nota de marmitas pode já ter sido usada em outro mês.
  const [receiptHashValue, setReceiptHashValue] = useState<string | null>(null);
  const receiptValidation = useValidateReceipt();

  // B16: ref para o FileReader em curso, permitindo abortar em unmount /
  // troca de arquivo. Evita setState em componente desmontado.
  const readerRef = useRef<FileReader | null>(null);

  const isEditing = !!expense;
  // Só leitura: despesa já enviada, ou de outro colaborador (gestor vendo a da equipe).
  const isReadOnly = !!(expense && (expense.status !== 'draft' || expense.user_id !== profile?.id));
  const hasExistingReceipt = expense?.receipt_path ? true : false;
  const hasReceipt = receiptFile !== null || hasExistingReceipt;
  const categoryRequiresReceipt = selectedCategory?.requires_receipt || false;
  const requiresReceipt = policy?.require_receipt || categoryRequiresReceipt;

  // B17: schema é memoizado — antes era recriado a cada render, o que
  // forçava o zodResolver a reidentar e quebrava referência estável.
  const formSchema = useMemo(
    () =>
      z
        .object({
          date: z.date({ required_error: 'Selecione uma data' }),
          description: z.string().trim().max(200, 'Até 200 caracteres'),
          category_id: z.string().optional(),
          amount: z
            .string()
            .min(1, 'Valor é obrigatório')
            .refine((v) => !amountFieldError(v), (v) => ({ message: amountFieldError(v) ?? '' })),
          payment_method: z.enum(['personal_card', 'corporate_card', 'cash', 'other']),
          is_reimbursable: z.boolean(),
          is_event: z.boolean(),
          by_km: z.boolean(),
          distance_km: z.string().optional(),
          marmita: z.boolean(),
          food_days: z.string().optional(),
          notes: z.string().optional(),
          cost_center_id: z.string().optional(),
          project_id: policy?.require_project
            ? z.string().min(1, 'Projeto é obrigatório')
            : z.string().optional(),
        })
        // Exceção de evento (libera o teto diário) exige justificativa escrita.
        .superRefine((val, ctx) => {
          // Descrição só é exigida onde o aprovador precisa de contexto: reembolso de
          // deslocamento por km. Nota de marmitas leva a conta nas observações.
          const kind = categories?.find((c) => c.id === val.category_id)?.kind;
          if (kind === 'food' && !val.is_event && val.marmita && !parseMarmitaDays(val.food_days ?? '')) {
            ctx.addIssue({
              path: ['food_days'],
              code: z.ZodIssueCode.custom,
              message: 'Informe de 2 a 31 dias',
            });
          }
          if (val.by_km && val.description.trim().length < 3) {
            ctx.addIssue({
              path: ['description'],
              code: z.ZodIssueCode.custom,
              message: 'Descreva o deslocamento (origem, destino e motivo).',
            });
          }
          if (val.is_event && (!val.notes || val.notes.trim().length < 3)) {
            ctx.addIssue({
              path: ['notes'],
              code: z.ZodIssueCode.custom,
              message: 'Descreva em Observações o motivo da exceção de evento.',
            });
          }
        }),
    [policy?.require_project, categories]
  );

  type FormData = z.infer<typeof formSchema>;

  const form = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      date: new Date(),
      description: '',
      category_id: '',
      amount: '',
      payment_method: 'personal_card',
      is_reimbursable: true,
      is_event: false,
      by_km: false,
      distance_km: '',
      marmita: false,
      food_days: '',
      notes: '',
      cost_center_id: '',
      project_id: '',
    },
  });

  // Watch category changes
  const watchedCategoryId = form.watch('category_id');
  const watchedDate = form.watch('date');
  const watchedAmount = form.watch('amount');
  const watchedByKm = form.watch('by_km');
  const watchedDistanceKm = form.watch('distance_km');
  const watchedIsEvent = form.watch('is_event');
  const isTransport = selectedCategory?.kind === 'transport';
  const isFood = selectedCategory?.kind === 'food';
  const watchedFoodDays = form.watch('food_days');
  const isMarmita = isFood && !watchedIsEvent && form.watch('marmita');
  const foodDaysNum = isMarmita ? parseMarmitaDays(watchedFoodDays ?? '') ?? 1 : 1;
  const descriptionRequired = form.watch('by_km');
  const kmRateCents = policy?.km_rate_cents ?? 120;

  // Alimentação (sem evento): o campo Valor é o lançado, até dias × teto diário;
  // o valor da nota fica como referência (e é o que se compara com a leitura).
  const noteHash = isMarmita ? receiptHashValue ?? expense?.receipt_hash ?? null : null;
  const { data: noteUsage } = useNoteUsage(noteHash, expense?.id);
  const noteUsedCents = noteUsage?.usedCents ?? 0;
  const foodCap = useFoodCapAmount({
    active: isFood && !watchedIsEvent,
    dailyLimitCents: foodDailyLimit,
    days: foodDaysNum,
    setAmount: (v) => form.setValue('amount', v, { shouldValidate: true }),
    usedCents: noteUsedCents,
  });
  const { reset: resetFoodCap, referenceCents } = foodCap;

  // Fora de categoria de transporte, o modo km não se aplica.
  useEffect(() => {
    if (!isTransport && form.getValues('by_km')) {
      form.setValue('by_km', false);
      form.setValue('distance_km', '');
    }
  }, [isTransport, form]);

  // Veículo próprio (Política 4.4.6): valor = km × tarifa (R$ 1,20), travado —
  // o usuário informa a distância, o sistema calcula o reembolso.
  useEffect(() => {
    if (isTransport && watchedByKm && watchedDistanceKm) {
      const km = parseKm(watchedDistanceKm);
      if (!Number.isNaN(km) && km > 0) {
        const value = ((km * kmRateCents) / 100).toFixed(2).replace('.', ',');
        if (form.getValues('amount') !== value) {
          form.setValue('amount', value, { shouldValidate: true });
        }
      }
    }
  }, [isTransport, watchedByKm, watchedDistanceKm, kmRateCents, form]);

  useEffect(() => {
    if (watchedCategoryId && categories) {
      const cat = categories.find(c => c.id === watchedCategoryId);
      setSelectedCategory(cat || null);
    } else {
      setSelectedCategory(null);
    }
  }, [watchedCategoryId, categories]);

  // B4 — Relatório da data selecionada via useQuery (sem race). Só leitura (D2).
  const dateStrForQuery =
    useCurrentReportFlow && watchedDate && !isEditing
      ? format(watchedDate, 'yyyy-MM-dd')
      : null;
  // O ciclo depende do dia de corte da política: só busca depois que ela carregou.
  const cycleCutoffDay = policy?.cycle_cutoff_day ?? DEFAULT_CYCLE_CUTOFF_DAY;
  const reportForDateQuery = useReportForDate(policy ? dateStrForQuery : null, cycleCutoffDay);
  const currentReportForDate: CurrentReport | null = reportForDateQuery.data ?? null;

  useEffect(() => {
    if (expense) {
      form.reset({
        date: parseISO(expense.date),
        description: expense.description,
        category_id: expense.category_id || '',
        amount: (expense.amount_cents / 100).toFixed(2).replace('.', ','),
        payment_method: expense.payment_method,
        is_reimbursable: expense.is_reimbursable,
        is_event: expense.is_event ?? false,
        by_km: expense.distance_km != null,
        distance_km: expense.distance_km != null ? String(expense.distance_km) : '',
        marmita: (expense.food_days ?? 1) > 1,
        food_days: (expense.food_days ?? 1) > 1 ? String(expense.food_days) : '',
        notes: expense.notes || '',
        cost_center_id: expense.cost_center_id || '',
        project_id: expense.project_id || '',
      });
      setReceiptFile(null);
      setReceiptPreview(null);
      setReceiptHashValue(null);
      resetFoodCap(expense.amount_cents);
    } else {
      form.reset({
        date: new Date(),
        description: '',
        category_id: '',
        amount: '',
        payment_method: 'personal_card',
        is_reimbursable: true,
        // Sem estes três o zod recusava o submit em silêncio (boolean undefined).
        is_event: false,
        by_km: false,
        distance_km: '',
        marmita: false,
        food_days: '',
        notes: '',
        cost_center_id: '',
        project_id: '',
      });
      setReceiptFile(null);
      setReceiptPreview(null);
      setReceiptHashValue(null);
      resetFoodCap();
    }
  }, [expense, form, open, resetFoodCap]);

  // Última (arquivo, data, valor) mandada para a leitura: só revalida quando algo muda de
  // fato. Antes o effect reagia ao próprio status da validação e chamava a IA sem parar.
  const lastValidatedRef = useRef<{ file: File; date: string; amount: number } | null>(null);
  const { validate: validateReceipt, reset: resetValidation } = receiptValidation;

  const triggerValidation = useCallback((file: File) => {
    const dateVal = form.getValues('date');
    const amountStr = form.getValues('amount');
    // Antes saía aqui sem valor digitado — e quem anexava a nota primeiro nunca
    // tinha a leitura. Valor 0 = "só extrair", sem acusar divergência.
    const formDate = format(dateVal ?? new Date(), 'yyyy-MM-dd');
    // Alimentação: compara com o valor da NOTA — o lançado pode ser menor por causa do teto.
    const formAmountCents = referenceCents(amountStr || '') || 0;
    const last = lastValidatedRef.current;
    if (last && last.file === file && last.date === formDate && last.amount === formAmountCents) return;
    lastValidatedRef.current = { file, date: formDate, amount: formAmountCents };
    validateReceipt(file, formDate, formAmountCents);
  }, [form, validateReceipt, referenceCents]);

  const handleFileChange = async (file: File | null) => {
    if (!file) {
      setReceiptFile(null);
      setReceiptPreview(null);
      setReceiptHashValue(null);
      lastValidatedRef.current = null;
      resetValidation();
      return;
    }

    // Convert HEIC to JPEG if needed
    let processedFile = file;
    try {
      setIsConverting(true);
      processedFile = await convertHeicToJpeg(file);
    } catch (err) {
      console.error('HEIC conversion failed:', err);
      toast.error('Não foi possível converter a imagem. Tente outro formato.');
      setIsConverting(false);
      return;
    }
    setIsConverting(false);

    const problem = await receiptFileProblem(processedFile);
    if (problem) {
      toast.error(problem);
      return;
    }

    setReceiptFile(processedFile);
    setReceiptHashValue(await receiptHash(processedFile));

    if (processedFile.type.startsWith('image/')) {
      // B16: cancelar reader anterior (se houver) e guardar instância
      // em ref para abortar em cleanup do useEffect / unmount.
      if (readerRef.current) {
        readerRef.current.abort();
      }
      const reader = new FileReader();
      readerRef.current = reader;
      reader.onloadend = () => {
        if (readerRef.current === reader) {
          setReceiptPreview(reader.result as string);
        }
      };
      reader.readAsDataURL(processedFile);
      triggerValidation(processedFile);
    } else {
      setReceiptPreview(null);
      lastValidatedRef.current = null;
      resetValidation();
    }
  };

  // B16: garantir abort em unmount.
  useEffect(() => {
    return () => {
      if (readerRef.current) {
        readerRef.current.abort();
        readerRef.current = null;
      }
    };
  }, []);

  // Revalida quando data ou valor mudam depois do anexo, com debounce para não chamar a
  // IA a cada tecla. Só depois da leitura inicial (disparada em handleFileChange).
  const watchedDateKey = watchedDate ? format(watchedDate, 'yyyy-MM-dd') : '';
  useEffect(() => {
    if (!receiptFile || !receiptFile.type.startsWith('image/')) return;
    if (lastValidatedRef.current?.file !== receiptFile) return;
    const t = setTimeout(() => triggerValidation(receiptFile), 600);
    return () => clearTimeout(t);
  }, [watchedDateKey, watchedAmount, foodCap.noteCents, receiptFile, triggerValidation]);

  // Preenche valor, data e descrição com o que a nota diz — uma vez por arquivo, sem
  // sobrescrever o que a pessoa já digitou. A data decide o ciclo: nota de 24/09 entra
  // no relatório de setembro, não no do dia em que foi lançada.
  const autofilledRef = useRef<File | null>(null);
  useEffect(() => {
    const r = receiptValidation.result;
    if (!r || !receiptFile || isEditing || autofilledRef.current === receiptFile) return;
    autofilledRef.current = receiptFile;
    if (r.issues.includes('not_a_receipt')) {
      toast.warning('Isso não parece um comprovante. Confira a foto anexada — nada foi preenchido.');
      return;
    }
    const filled: string[] = [];
    if (r.extracted_amount_cents && r.extracted_amount_cents > 0 && !form.getValues('amount')) {
      // Alimentação: o campo recebe o lançado (até o teto) e a nota fica de referência.
      foodCap.applyNote(r.extracted_amount_cents);
      filled.push('valor');
    }
    if (r.extracted_date) {
      const d = parseISO(r.extracted_date);
      const current = form.getValues('date');
      if (d <= endOfToday() && d >= minExpenseDate(cycleCutoffDay)) {
        if (!current || format(current, 'yyyy-MM-dd') !== r.extracted_date) {
          form.setValue('date', d, { shouldValidate: true });
          filled.push('data');
        }
      }
      // Fora da janela: a despesa fica com hoje e o aviso amarelo explica (receiptDateNotice).
    }
    if (r.extracted_supplier && !form.getValues('description')) {
      form.setValue('description', r.extracted_supplier.slice(0, 200));
      filled.push('estabelecimento');
    }
    if (!filled.length) return;
    const review = readingReview(r);
    if (review.amount || review.date) {
      toast.warning(`Preenchido pela nota: ${filled.join(', ')}. Leitura com dúvida — confira os campos destacados.`);
    } else {
      toast.success(`Preenchido pela nota: ${filled.join(', ')}. Confira antes de salvar.`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- foodCap.applyNote muda a cada render; o effect roda uma vez por arquivo.
  }, [receiptValidation.result, receiptFile, isEditing, form]);

  // Destaque enquanto o campo ainda tem o que a leitura duvidosa trouxe; some quando
  // a pessoa corrige.
  const readResult = receiptValidation.result;
  const readReview = receiptValidation.review;
  const canFlag = !isReadOnly && !!receiptFile && !!readResult;
  const flagAmount =
    canFlag &&
    readReview.amount &&
    readResult.extracted_amount_cents != null &&
    referenceCents(watchedAmount || '') === readResult.extracted_amount_cents;
  const flagDate =
    canFlag && readReview.date && !!readResult.extracted_date && watchedDateKey === readResult.extracted_date;

  // Mesmo caminho da captura rápida (lib/receipts): sobe o arquivo e grava path + hash.
  const uploadReceipt = async (expenseId: string, reportId: string | null | undefined, noteCents?: number | null) => {
    if (!receiptFile || !profile?.org_id) return;
    await attachReceipt({
      noteCents,
      file: receiptFile,
      orgId: profile.org_id,
      userId: profile.id,
      reportId,
      expenseId,
      receiptDate: receiptValidation.result?.extracted_date ?? null,
    });
  };

  // A despesa já foi gravada quando isto roda. Se o upload falhar, fecha o diálogo:
  // reenviar o form criaria a despesa de novo (e ela viraria possível duplicidade).
  const uploadAfterSave = async (
    expenseId: string,
    reportId: string | null | undefined,
    failMessage: string,
    noteCents?: number | null,
  ) => {
    try {
      await uploadReceipt(expenseId, reportId, noteCents);
      // receipt_path foi gravado depois do onSuccess da mutation: sem isso a lista e o
      // relatório seguiam mostrando a despesa sem comprovante até o próximo refetch.
      queryClient.invalidateQueries({ queryKey: ['expenses'] });
      queryClient.invalidateQueries({ queryKey: ['report'] });
    } catch (err) {
      console.error('receipt upload failed', err);
      toast.error(failMessage, { duration: 8000 });
    }
  };

  const onSubmit = async (data: FormData) => {
    if (requiresReceipt && !hasReceipt && !isEditing) {
      form.setError('root', { message: 'Comprovante é obrigatório' });
      return;
    }

    if (data.by_km) {
      const km = parseKm(data.distance_km || '');
      if (Number.isNaN(km) || km <= 0) {
        form.setError('distance_km', { message: 'Informe a distância em km' });
        return;
      }
    }

    // Motor de política — comprovante (OCR): PIX, sem CNPJ e cartão sem NF bloqueiam
    // (PO-0002 4.9.3). Data divergente do dia (4.9.1) só avisa; o gestor vê o selo.
    const receiptBlocks = receiptPolicyBlocks(receiptValidation.result);
    if (receiptBlocks.length > 0) {
      form.setError('root', { message: receiptBlocks[0] });
      return;
    }

    setIsUploading(true);

    try {
      const amountCents = Math.round(
        parseAmountToCents(data.amount)
      );

      // Nota de marmitas: a conta (total ÷ dias trabalhados) vai nas observações. Na
      // edição sem nota nova e sem mudar os dias, a linha já gravada (com o total da
      // nota) fica como está: o campo Valor ali é o lançado, não a nota.
      const keepMarmitaLine =
        isEditing && foodCap.noteCents == null && (expense?.food_days ?? 1) === foodDaysNum && !!marmitaNoteLine(data.notes);
      const noteTotalCents = isMarmita ? foodCap.noteCents ?? expense?.note_cents ?? amountCents : null;
      const notes = !isMarmita
        ? withMarmitaNote(data.notes, null)
        : keepMarmitaLine && !noteUsedCents
          ? data.notes ?? ''
          : withMarmitaNote(
              data.notes,
              marmitaNote(noteTotalCents ?? amountCents, foodDaysNum, foodDailyLimit) +
                (noteUsedCents > 0
                  ? `. Nota já usada em ${formatCurrency(noteUsedCents)} em outro mês; neste mês ${formatCurrency(amountCents)}.`
                  : ''),
            );

      const payload = {
        date: format(data.date, 'yyyy-MM-dd'),
        description:
          data.description.trim() ||
          (isMarmita
            ? `Marmitas (${foodDaysNum} dias trabalhados)`
            : `${selectedCategory?.name ?? 'Despesa'} ${format(data.date, 'dd/MM')}`),
        category_id: data.category_id || null,
        amount_cents: amountCents,
        payment_method: data.payment_method,
        is_reimbursable: data.is_reimbursable,
        is_event: data.is_event,
        distance_km:
          data.by_km && data.distance_km
            ? parseKm(data.distance_km)
            : null,
        notes: notes || null,
        cost_center_id: data.cost_center_id || null,
        project_id: data.project_id || null,
        food_days: foodDaysNum,
        note_cents: noteTotalCents,
        receipt_hash: receiptFile ? await receiptHash(receiptFile) : undefined,
      };

      if (isEditing && expense) {
        // Sem receipt_path no payload: mandar null em toda edição apagava o comprovante
        // anexado. O caminho do arquivo novo é gravado por attachReceipt.
        await updateExpense.mutateAsync({ id: expense.id, ...payload });
        if (receiptFile) {
          await uploadAfterSave(
            expense.id,
            expense.report?.id,
            'Alterações salvas, mas o comprovante novo não subiu. Tente anexar de novo em Despesas › Editar.',
            noteTotalCents,
          );
        }
      } else if (useCurrentReportFlow) {
        // Nota de marmitas: o hash vai junto com o valor da nota no anexo, para o banco
        // conferir o que sobra dela (a criação pela RPC não recebe o valor da nota).
        const result = await createExpenseInReport.mutateAsync(
          isMarmita ? { ...payload, receipt_hash: undefined } : payload,
        );
        if (receiptFile && result.expense?.id) {
          // Despesa tardia não tem `report`; a pasta segue o relatório do período.
          await uploadAfterSave(
            result.expense.id,
            result.report?.id ?? result.late_report?.id,
            'Despesa salva sem comprovante: o arquivo não subiu. Anexe depois em Despesas › Editar.',
            noteTotalCents,
          );
        }
      } else {
        await createExpense.mutateAsync(payload);
      }

      onOpenChange(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Erro ao salvar despesa. Verifique o comprovante.';
      toast.error(message);
    } finally {
      setIsUploading(false);
    }
  };

  const isLoading = createExpense.isPending || updateExpense.isPending || createExpenseInReport.isPending || isUploading;
  const requireReceiptError = requiresReceipt && !hasReceipt && !isEditing;

  const dailyLimitInfo = selectedCategory?.daily_limit_cents 
    ? `Limite diário: ${formatCurrency(selectedCategory.daily_limit_cents)}`
    : null;

  // Ciclo da data ainda sem relatório: mostra o período calculado e avisa que o
  // relatório nasce ao salvar (antes ele era criado só por escolher a data).
  const reportToBeCreated =
    !isEditing && !!dateStrForQuery && !!policy && reportForDateQuery.isFetched && !currentReportForDate;
  const displayReport = isEditing
    ? null
    : currentReportForDate ||
      (reportToBeCreated && dateStrForQuery ? cycleForDate(dateStrForQuery, cycleCutoffDay) : null) ||
      dashboardContext?.current_report;
  const cycleClosed = !isEditing && !!currentReportForDate && currentReportForDate.status !== 'draft';
  // Editar a data não troca o lançamento de relatório: avisa quando ela sai do período.
  const outsideReport =
    isEditing &&
    !!expense?.report?.start_date &&
    !!expense?.report?.end_date &&
    !!watchedDateKey &&
    (watchedDateKey < expense.report.start_date || watchedDateKey > expense.report.end_date);

  const formContent = (
    <Form {...form}>
      <form
        onSubmit={form.handleSubmit(onSubmit, (errors) => {
          const first = Object.values(errors)[0] as { message?: string } | undefined;
          toast.error(first?.message || 'Revise os campos destacados antes de salvar.');
        })}
        className="space-y-4"
      >
        {/* Period indicator */}
        {useCurrentReportFlow && displayReport && (
          <Alert>
            <AlertDescription className="text-sm">
              Período: {format(parseISO(displayReport.start_date), 'dd/MM')} - {format(parseISO(displayReport.end_date), 'dd/MM')} ({displayReport.title}
              {reportToBeCreated ? ', será criado ao salvar' : ''})
              {cycleClosed && (
                <span className="mt-1 block text-[hsl(var(--status-event))]">
                  Este relatório já foi enviado. A despesa vai ficar avulsa e o gestor decide se ela
                  entra neste mês ou no próximo.
                </span>
              )}
            </AlertDescription>
          </Alert>
        )}
        {isEditing && expense?.report && (
          <Alert>
            <AlertDescription className="text-sm" data-testid="expense-report-info">
              Este lançamento está no <strong>{expense.report.title}</strong>
              {expense.report.start_date && expense.report.end_date && (
                <> ({format(parseISO(expense.report.start_date), 'dd/MM')} a {format(parseISO(expense.report.end_date), 'dd/MM')})</>
              )}
              .
              {outsideReport && (
                <span className="mt-1 block text-[hsl(var(--status-event))]" data-testid="expense-outside-report">
                  A nova data fica fora desse período, mas o lançamento continua no {expense.report.title}.
                </span>
              )}
            </AlertDescription>
          </Alert>
        )}

        {/* Date and Amount - stack on mobile */}
        <div className="grid gap-4 grid-cols-1 sm:grid-cols-2">
          <FormField
            control={form.control}
            name="date"
            render={({ field }) => (
              <FormItem className="flex flex-col">
                <FormLabel>Data</FormLabel>
                <DatePopover
                  value={field.value}
                  onChange={field.onChange}
                  disabled={(date) => date > endOfToday() || date < minExpenseDate(cycleCutoffDay)}
                >
                  <FormControl>
                    <Button
                      variant="outline"
                      disabled={isReadOnly}
                      data-testid="expense-date-btn"
                      className={cn(
                        'h-12 pl-3 text-left font-normal',
                        !field.value && 'text-muted-foreground',
                        flagDate && READ_WARN_FIELD,
                      )}
                    >
                      {field.value ? (
                        format(field.value, 'dd/MM/yyyy', { locale: ptBR })
                      ) : (
                        <span>Selecione</span>
                      )}
                      <CalendarIcon className="ml-auto h-4 w-4 opacity-50" />
                    </Button>
                  </FormControl>
                </DatePopover>
                {flagDate && <p className={READ_WARN_TEXT}>Confira a data lida</p>}
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="amount"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Valor (R$)</FormLabel>
                <FormControl>
                  <Input
                    placeholder="0,00"
                    {...field}
                    onBlur={(e) => {
                      const formatted = formatAmountInput(e.target.value);
                      field.onChange(formatted);
                      if (!watchedByKm) foodCap.onAmountBlur(formatted);
                      field.onBlur();
                    }}
                    disabled={isReadOnly}
                    readOnly={watchedByKm}
                    className={cn('h-12', watchedByKm && 'bg-muted', flagAmount && READ_WARN_FIELD)}
                    inputMode="decimal"
                    data-testid="expense-amount-input"
                  />
                </FormControl>
                {flagAmount && <p className={READ_WARN_TEXT}>Confira o valor lido</p>}
                {watchedByKm && (
                  <p className="text-xs text-muted-foreground">
                    Calculado: km × {formatCurrency(kmRateCents)}
                  </p>
                )}
                {!isReadOnly && <FoodCapHint cap={foodCap} amount={field.value} />}
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                Descrição
                {descriptionRequired ? (
                  <span className="text-destructive"> *</span>
                ) : (
                  <span className="font-normal text-muted-foreground"> (opcional)</span>
                )}
              </FormLabel>
              <FormControl>
                <Input
                  placeholder={
                    descriptionRequired
                      ? watchedByKm
                        ? 'Ex: Escritório → cliente Zaffari, reunião de fechamento'
                        : ''
                      : 'Ex: Almoço com cliente'
                  }
                  {...field}
                  disabled={isReadOnly}
                  className="h-12"
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        {/* Category and Payment - stack on mobile */}
        <div className="grid gap-4 grid-cols-1 sm:grid-cols-2">
          <FormField
            control={form.control}
            name="category_id"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Tipo de Despesa</FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value}
                  disabled={isReadOnly}
                >
                  <FormControl>
                    <SelectTrigger className="h-12">
                      <SelectValue placeholder="Selecione" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {groupBySector(
                      forSector(categories?.filter((c) => c.is_active) ?? [], profile?.sector, expense?.category_id),
                    ).map((g) => (
                      <SelectGroup key={g.sector}>
                        <SelectLabel>{g.sector}</SelectLabel>
                        {g.items.map((cat) => (
                          <SelectItem key={cat.id} value={cat.id}>
                            {cat.name}
                            {cat.daily_limit_cents && (
                              <span className="text-muted-foreground ml-1">
                                (até {formatCurrency(cat.daily_limit_cents)}/dia)
                              </span>
                            )}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))}
                  </SelectContent>
                </Select>
                {dailyLimitInfo && (
                  <p className="text-xs text-muted-foreground flex items-center gap-1">
                    <AlertTriangle className="h-3 w-3" />
                    {dailyLimitInfo}
                  </p>
                )}
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="payment_method"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Forma de Pagamento</FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value}
                  disabled={isReadOnly}
                >
                  <FormControl>
                    <SelectTrigger className="h-12">
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {Object.entries(PAYMENT_METHOD_LABELS).map(([key, label]) => (
                      <SelectItem key={key} value={key}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        {/* Veículo próprio — reembolso por km (Política 4.4.6) */}
        {isTransport && !isReadOnly && (
          <div className="rounded-lg border p-3 space-y-3">
            <FormField
              control={form.control}
              name="by_km"
              render={({ field }) => (
                <FormItem className="flex flex-row items-center justify-between space-y-0">
                  <div className="space-y-0.5 pr-3">
                    <FormLabel>Reembolso por quilometragem</FormLabel>
                    <p className="text-xs text-muted-foreground">
                      Veículo próprio: {formatCurrency(kmRateCents)}/km. Informe a
                      distância e o percurso; o valor é calculado automaticamente.
                    </p>
                  </div>
                  <FormControl>
                    <Checkbox checked={field.value} onCheckedChange={field.onChange} />
                  </FormControl>
                </FormItem>
              )}
            />
            {watchedByKm && (
              <FormField
                control={form.control}
                name="distance_km"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Distância (km)</FormLabel>
                    <FormControl>
                      <Input
                        placeholder="Ex: 24"
                        {...field}
                        className="h-12"
                        inputMode="decimal"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            )}
          </div>
        )}

        {/* Project + Cost Center (GAP-G005) */}
        <div className="grid gap-4 grid-cols-1 sm:grid-cols-2">
          <FormField
            control={form.control}
            name="project_id"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  Projeto
                  {policy?.require_project && <span className="text-destructive"> *</span>}
                </FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value}
                  disabled={isReadOnly}
                >
                  <FormControl>
                    <SelectTrigger className="h-12">
                      <SelectValue placeholder="Selecione" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {projects.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.code ? `${p.code} - ${p.name}` : p.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="cost_center_id"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Centro de Custo</FormLabel>
                <Select
                  onValueChange={field.onChange}
                  value={field.value}
                  disabled={isReadOnly}
                >
                  <FormControl>
                    <SelectTrigger className="h-12">
                      <SelectValue placeholder="Selecione" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {costCenters.map((cc) => (
                      <SelectItem key={cc.id} value={cc.id}>
                        {cc.code ? `${cc.code} - ${cc.name}` : cc.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        {/* Receipt Upload - Mobile optimized */}
        <div className="space-y-2">
          <FormLabel>
            Comprovante
            {requiresReceipt && <span className="text-destructive"> *</span>}
          </FormLabel>
          {isConverting ? (
            <div className="flex items-center gap-2 p-3 border rounded-lg bg-muted/50">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
              <span className="text-sm text-muted-foreground">Convertendo imagem...</span>
            </div>
          ) : (
            <ReceiptUpload
              file={receiptFile}
              preview={receiptPreview}
              hasExistingReceipt={hasExistingReceipt}
              required={requiresReceipt}
              disabled={isReadOnly}
              error={requireReceiptError}
              onFileChange={handleFileChange}
            />
          )}
          {readReview.notAReceipt ? (
            <p className={cn(READ_WARN_BOX, 'font-medium')} data-testid="not-a-receipt-warning">
              Isso não parece um comprovante. Anexe a foto da nota ou preencha os dados à mão.
            </p>
          ) : (
            <>
              <ReceiptValidation
                status={receiptValidation.status}
                divergences={receiptValidation.divergences}
                errorMessage={receiptValidation.errorMessage}
              />
              {!isReadOnly && receiptFile && receiptDateNotice(readResult, watchedDateKey) && (
                <p className={READ_WARN_BOX} data-testid="receipt-date-notice">
                  {receiptDateNotice(readResult, watchedDateKey)}
                </p>
              )}
              {readReview.messages.length > 0 && (
                <ul className={cn(READ_WARN_BOX, 'space-y-0.5')} data-testid="reading-issues">
                  {readReview.messages.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>

        {isFood && !watchedIsEvent && (
          <MarmitaFields
            id="form-marmita"
            checked={form.watch('marmita')}
            onCheckedChange={(v) => {
              form.setValue('marmita', v);
              if (!v) form.setValue('food_days', '', { shouldValidate: true });
            }}
            days={watchedFoodDays ?? ''}
            onDaysChange={(v) => form.setValue('food_days', v, { shouldValidate: form.formState.isSubmitted })}
            noteCents={foodCap.noteCents ?? expense?.note_cents ?? (parseAmountToCents(watchedAmount || '') || null)}
            usedCents={noteUsedCents}
            dailyLimitCents={foodDailyLimit}
            disabled={isReadOnly}
            error={form.formState.errors.food_days?.message}
          />
        )}

        <FormField
          control={form.control}
          name="notes"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                Observações
                {watchedIsEvent && <span className="text-destructive"> *</span>}
              </FormLabel>
              <FormControl>
                <Textarea
                  placeholder={
                    watchedIsEvent
                      ? 'Descreva o motivo da exceção de evento...'
                      : 'Observações adicionais...'
                  }
                  {...field}
                  disabled={isReadOnly}
                  className="min-h-[80px]"
                />
              </FormControl>
              {watchedIsEvent && (
                <p className="text-xs text-muted-foreground">
                  Obrigatório: justifique por que essa despesa foge do combinado.
                </p>
              )}
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="is_reimbursable"
          render={({ field }) => (
            <FormItem className="flex flex-row items-start space-x-3 space-y-0 py-2">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  disabled={isReadOnly}
                />
              </FormControl>
              <div className="space-y-1 leading-none">
                <FormLabel>Reembolsável</FormLabel>
              </div>
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="is_event"
          render={({ field }) => (
            <FormItem className="flex flex-row items-start space-x-3 space-y-0 py-2">
              <FormControl>
                <Checkbox
                  checked={field.value}
                  onCheckedChange={field.onChange}
                  disabled={isReadOnly}
                />
              </FormControl>
              <div className="space-y-1 leading-none">
                <FormLabel>Evento</FormLabel>
                <p className="text-xs text-muted-foreground">
                  Exceção aprovada pela Diretoria (refeição/despesa de evento). Libera o
                  teto diário e envia para revisão — exige justificativa em Observações.
                </p>
              </div>
            </FormItem>
          )}
        />

        {form.formState.errors.root && (
          <p className="text-sm text-destructive">
            {form.formState.errors.root.message}
          </p>
        )}

        {!isReadOnly && (
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-3 pt-4">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="h-12"
            >
              Cancelar
            </Button>
            <Button type="submit" disabled={isLoading} className="h-12">
              {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {isEditing ? 'Salvar' : 'Criar Despesa'}
            </Button>
          </div>
        )}
      </form>
    </Form>
  );

  const title = isReadOnly
    ? 'Detalhes da Despesa'
    : isEditing
    ? 'Editar Despesa'
    : 'Nova Despesa';

  // Use Drawer on mobile, Dialog on desktop
  if (isMobile) {
    // Sem fechar ao tocar fora nem ao arrastar: no celular o lançamento sumia no meio.
    return (
      <Drawer open={open} onOpenChange={onOpenChange} dismissible={false}>
        <DrawerContent className="max-h-[90vh]">
          <DrawerHeader className="relative pr-14">
            <DrawerTitle>{title}</DrawerTitle>
            <DrawerCloseButton onClick={() => onOpenChange(false)} />
          </DrawerHeader>
          <div className="overflow-y-auto px-4 pb-6">
            {formContent}
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Tocar fora não fecha: perdia o lançamento pela metade. Fecha no X ou em Cancelar. */}
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {formContent}
      </DialogContent>
    </Dialog>
  );
}