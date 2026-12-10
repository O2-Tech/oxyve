/**
 * Pedidos da Telma (10/12/2026), com backend falso:
 * - tocar fora da janela de lançamento não apaga o que foi preenchido;
 * - editar um lançamento dentro do relatório mostra de qual mês ele é e avisa
 *   quando a nova data sai do período;
 * - nota de marmitas já usada em outro mês: só entra o que sobra dela;
 * - com a área no perfil, o tipo de despesa mostra só as categorias da área.
 */
import { test, expect, devices, type Page, type Route } from '@playwright/test';
import { format, subDays } from 'date-fns';
import { mockSupabase, CATEGORIES } from './support/mockSupabase';

const MOCK = 'https://e2e-mock.supabase.co';
const ORG = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-0000000000aa';
const REPORT_ID = '00000000-0000-4000-8000-0000000000r9';
const EXPENSE_ID = '00000000-0000-4000-8000-0000000000e9';

const json = (route: Route, body: unknown) =>
  route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*', 'content-range': '0-0/0' },
    body: JSON.stringify(body),
  });
const single = (route: Route, rows: unknown[]) =>
  (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object') ? json(route, rows[0]) : json(route, rows);

/** Início do ciclo (dia 25) que contém hoje. */
function cycleStart(): Date {
  const t = new Date();
  return t.getDate() >= 25 ? new Date(t.getFullYear(), t.getMonth(), 25) : new Date(t.getFullYear(), t.getMonth() - 1, 25);
}
const iso = (d: Date) => format(d, 'yyyy-MM-dd');

function expense(date: string) {
  return {
    id: EXPENSE_ID, org_id: ORG, user_id: USER, date, description: 'Almoço', category_id: CATEGORIES[0].id,
    category: { name: CATEGORIES[0].name }, amount_cents: 3000, reimbursable_cents: 3000, currency: 'BRL',
    payment_method: 'personal_card', is_reimbursable: true, is_event: false, distance_km: null, food_days: 1,
    notes: '', cost_center_id: null, project_id: null, status: 'draft', receipt_path: null, late_decision: null,
    is_out_of_policy: false, created_at: `${date}T10:00:00Z`, updated_at: `${date}T10:00:00Z`,
  };
}

async function receiptPhoto(page: Page) {
  const other = await page.context().newPage();
  await other.setViewportSize({ width: 300, height: 400 });
  await other.setContent('<div style="font:16px monospace;padding:24px;background:#fff">SEMANA LIGHT<br>8 MARMITAS<br>TOTAL R$ 105,45</div>');
  const buffer = await other.screenshot();
  await other.close();
  return { name: 'marmitas.png', mimeType: 'image/png', buffer };
}

test.describe('celular', () => {
  test.use({ viewport: devices['iPhone 13'].viewport, isMobile: true, hasTouch: true });

  test('tocar fora da gaveta não apaga o lançamento; o X fecha', async ({ page }) => {
    await mockSupabase(page);
    await page.goto('/app/expenses');
    await page.getByRole('button', { name: 'Sem foto' }).first().click();
    await page.getByPlaceholder('Ex: Almoço com cliente').fill('Táxi até o cliente');
    await page.mouse.click(190, 20);
    await page.waitForTimeout(400);
    await expect(page.getByPlaceholder('Ex: Almoço com cliente')).toHaveValue('Táxi até o cliente');
    await page.getByTestId('drawer-close').click();
    await expect(page.getByRole('heading', { name: 'Nova Despesa' })).toHaveCount(0);
  });

  test('editar no relatório mostra o mês e avisa data fora do período', async ({ page }) => {
    const start = cycleStart();
    const end = subDays(new Date(start.getFullYear(), start.getMonth() + 1, 25), 1);
    const report = {
      id: REPORT_ID, org_id: ORG, user_id: USER, title: 'Relatório do ciclo', status: 'draft',
      start_date: iso(start), end_date: iso(end), due_date: iso(end), cycle_key: iso(end).slice(0, 7),
      created_at: `${iso(start)}T00:00:00Z`,
    };
    await mockSupabase(page);
    await page.route(`${MOCK}/rest/v1/reports**`, (r) => single(r, [report]));
    await page.route(`${MOCK}/rest/v1/report_items**`, (r) => json(r, [{ id: 'ri1', expense: expense(iso(start)) }]));
    await page.route(`${MOCK}/rest/v1/expenses**`, (r) => single(r, [expense(iso(start))]));
    await page.goto(`/app/reports/${REPORT_ID}`);
    await page.getByRole('button', { name: 'Editar lançamento' }).first().click();

    const info = page.getByTestId('expense-report-info');
    await expect(info).toContainText('Relatório do ciclo');
    await expect(info).toContainText(`(${format(start, 'dd/MM')} a ${format(end, 'dd/MM')})`);
    await expect(page.getByTestId('expense-outside-report')).toHaveCount(0);

    await page.getByTestId('expense-date-btn').click();
    await page.getByRole('gridcell', { name: '22' }).first().click();
    await expect(page.getByTestId('expense-outside-report')).toContainText('continua no Relatório do ciclo');
  });

  test('nota de marmitas usada em outro mês: entra só o que sobra', async ({ page }) => {
    await mockSupabase(page);
    await page.route(`${MOCK}/rest/v1/expense_categories**`, (r) =>
      json(r, CATEGORIES.map((c) => ({ ...c, requires_receipt: false }))),
    );
    await page.route(`${MOCK}/rest/v1/expenses**`, (r) =>
      r.request().url().includes('receipt_hash=eq.')
        ? json(r, [{ id: 'mes-passado', date: '2026-11-09', amount_cents: 5000 }])
        : json(r, []),
    );
    const foto = await receiptPhoto(page);
    await page.goto('/app/expenses');
    await page.getByRole('button', { name: 'Sem foto' }).first().click();
    await page.getByText('Tipo de Despesa').locator('..').getByRole('combobox').click();
    await page.getByRole('option', { name: CATEGORIES[0].name }).click();
    await page.locator('input[type=file]').first().setInputFiles(foto);
    await page.getByTestId('form-marmita-switch').click();
    await page.getByTestId('form-marmita-days').fill('7');
    const valor = page.getByTestId('expense-amount-input');
    await valor.fill('105,45');
    await valor.blur();
    await expect(page.getByTestId('form-marmita-used')).toContainText('já foi usada em R$');
    await expect(valor).toHaveValue('55,45');
  });

  test('com área no perfil, só as categorias da área e as gerais', async ({ page }) => {
    await mockSupabase(page);
    await page.route(`${MOCK}/rest/v1/profiles**`, (r) =>
      single(r, [{ id: USER, org_id: ORG, full_name: 'Pessoa de Teste', email: 'colaborador@o2inc.com.br', sector: 'Comercial' }]),
    );
    await page.goto('/app/expenses');
    await page.getByRole('button', { name: 'Sem foto' }).first().click();
    await page.getByText('Tipo de Despesa').locator('..').getByRole('combobox').click();
    await expect(page.getByRole('option', { name: 'Alimentação – Comercial' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Hospedagem' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Alimentação – Administrativo' })).toHaveCount(0);
  });
});

test('computador: clicar fora da janela não fecha', async ({ page }) => {
  await mockSupabase(page);
  await page.goto('/app/expenses');
  await page.getByRole('button', { name: 'Sem foto' }).first().click();
  await page.getByPlaceholder('Ex: Almoço com cliente').fill('Táxi');
  await page.mouse.click(10, 10);
  await expect(page.getByPlaceholder('Ex: Almoço com cliente')).toHaveValue('Táxi');
});
