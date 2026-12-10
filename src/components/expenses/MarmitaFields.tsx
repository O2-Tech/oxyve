import { UtensilsCrossed } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { formatCurrency, marmitaNote, parseMarmitaDays } from '@/lib/constants';
import { READ_WARN_TEXT } from './readingWarning';

interface Props {
  id: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  days: string;
  onDaysChange: (days: string) => void;
  /** Valor total da nota (antes do teto); null enquanto não há valor. */
  noteCents: number | null;
  dailyLimitCents: number;
  /** Quanto desta nota já foi lançado em outro mês (mesma foto). */
  usedCents?: number;
  disabled?: boolean;
  error?: string;
}

/**
 * Nota única de marmitas: a pessoa informa os dias trabalhados e a observação
 * "total ÷ dias = valor/dia" vai junto com a despesa para o aprovador. O reembolso
 * para em dias × teto diário (o banco aplica o mesmo teto).
 */
export function MarmitaFields({
  id,
  checked,
  onCheckedChange,
  days,
  onDaysChange,
  noteCents,
  dailyLimitCents,
  usedCents = 0,
  disabled,
  error,
}: Props) {
  const daysNum = parseMarmitaDays(days);
  const preview = checked && daysNum && noteCents && noteCents > 0 ? marmitaNote(noteCents, daysNum, dailyLimitCents) : null;
  const over = !!preview && daysNum != null && Math.round(noteCents! / daysNum) > dailyLimitCents;

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <Label htmlFor={`${id}-switch`} className="flex items-center gap-1.5">
            <UtensilsCrossed className="h-4 w-4 text-muted-foreground" />
            Nota de marmitas
          </Label>
          <p className="text-xs text-muted-foreground">
            Uma nota só para as marmitas de vários dias. O total é dividido pelos dias trabalhados, até{' '}
            {formatCurrency(dailyLimitCents)}/dia. Se a nota vale para dois meses, lance aqui só os dias deste
            mês e, no mês seguinte, a mesma foto com os dias que faltam.
          </p>
        </div>
        <Switch
          id={`${id}-switch`}
          checked={checked}
          onCheckedChange={onCheckedChange}
          disabled={disabled}
          data-testid={`${id}-switch`}
        />
      </div>

      {checked && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-days`} className="o2-eyebrow">
            Dias trabalhados <span className="text-destructive">*</span>
          </Label>
          <Input
            id={`${id}-days`}
            type="number"
            inputMode="numeric"
            min={2}
            max={31}
            value={days}
            onChange={(e) => onDaysChange(e.target.value)}
            disabled={disabled}
            className="h-11 w-28"
            data-testid={`${id}-days`}
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          {usedCents > 0 && noteCents != null && (
            <p className="text-xs text-[hsl(var(--status-event))]" data-testid={`${id}-used`}>
              Esta nota já foi usada em {formatCurrency(usedCents)} em outro mês. Neste mês dá para lançar até{' '}
              {formatCurrency(Math.max(noteCents - usedCents, 0))}.
            </p>
          )}
          {preview && (
            <p className={over ? READ_WARN_TEXT : 'text-xs text-muted-foreground'} data-testid={`${id}-note`}>
              Vai nas observações: {preview}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
