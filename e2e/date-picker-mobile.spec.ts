/**
 * Editar a data de uma despesa no celular: o calendário fecha ao escolher o dia, reabre
 * no mês da data escolhida e tocar de novo no dia marcado não apaga a data.
 */
import { test, expect, devices } from '@playwright/test';
import { format } from 'date-fns';
import { mockSupabase, CATEGORIES } from './support/mockSupabase';

const hoje = format(new Date(), 'yyyy-MM-dd');
const expense = {
  id: '00000000-0000-4000-8000-0000000000e9',
  org_id: '00000000-0000-4000-8000-000000000001',
  user_id: '00000000-0000-4000-8000-0000000000aa',
  date: hoje,
  description: 'Marmitas',
  category_id: CATEGORIES[0].id,
  category: { name: CATEGORIES[0].name },
  amount_cents: 15000,
  payment_method: 'personal_card',
  is_reimbursable: true,
  is_event: false,
  distance_km: null,
  food_days: 5,
  notes: '',
  cost_center_id: null,
  project_id: null,
  status: 'draft',
  receipt_path: null,
  created_at: `${hoje}T10:00:00Z`,
  updated_at: `${hoje}T10:00:00Z`,
  report_expenses: [],
};

test.use({ viewport: devices['iPhone 13'].viewport, isMobile: true, hasTouch: true });

test('editar data no celular', async ({ page }) => {
  await mockSupabase(page);
  await page.route('https://e2e-mock.supabase.co/rest/v1/expenses**', (r) =>
    r.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify([expense]),
    }),
  );
  await page.goto('/app/expenses');
  await page.getByRole('button', { name: 'Ações da despesa' }).click();
  await page.getByRole('menuitem', { name: /Editar/ }).click();

  const data = page.getByTestId('expense-date-btn');
  await data.click();
  await page.getByRole('button', { name: /previous|anterior/i }).first().click();
  await page.getByRole('gridcell', { name: '20' }).first().click();
  await expect(page.getByRole('grid')).toHaveCount(0);

  const mesAnterior = new Date();
  mesAnterior.setDate(1);
  mesAnterior.setMonth(mesAnterior.getMonth() - 1);
  await expect(data).toHaveText(new RegExp(`20/${format(mesAnterior, 'MM/yyyy')}`));

  await data.click();
  await expect(page.getByRole('gridcell', { name: '20', selected: true })).toBeVisible();
  await page.getByRole('gridcell', { name: '20', selected: true }).click();
  await expect(data).toHaveText(new RegExp(`20/${format(mesAnterior, 'MM/yyyy')}`));
});
