import { useState, type ReactNode } from 'react';
import { Calendar } from '@/components/ui/calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

interface DatePopoverProps {
  value: Date | undefined;
  onChange: (date: Date) => void;
  disabled?: (date: Date) => boolean;
  /** O botão que abre o calendário (já dentro do FormControl). */
  children: ReactNode;
}

// Calendário de um campo de data. Fecha ao escolher o dia e abre no mês da data já
// escolhida: antes ficava aberto por cima do formulário (no celular, dentro da gaveta,
// parecia travado) e reabria no mês de hoje. Tocar de novo no dia marcado não apaga a data.
export function DatePopover({ value, onChange, disabled, children }: DatePopoverProps) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="single"
          selected={value}
          defaultMonth={value}
          onSelect={(d) => {
            if (d) onChange(d);
            setOpen(false);
          }}
          disabled={disabled}
          initialFocus
          className="pointer-events-auto"
        />
      </PopoverContent>
    </Popover>
  );
}
