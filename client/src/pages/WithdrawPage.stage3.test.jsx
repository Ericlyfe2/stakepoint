/**
 * Withdrawing never asks the player for another deposit. A blocked account is
 * sent to support; everyone else reaches the confirm step and the server decides.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const h = vi.hoisted(() => ({
  account: null,
  openDeposit: vi.fn(),
  setAccount: vi.fn(),
  withdraw: vi.fn(),
}));

vi.mock('../providers/AccountProvider.jsx', () => ({
  useAccount: () => ({ account: h.account, openDeposit: h.openDeposit, setAccount: h.setAccount }),
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock('../api/betApi.js', () => ({
  fetchTransactions: vi.fn().mockResolvedValue({ transactions: [] }),
  withdraw: (...args) => h.withdraw(...args),
}));

import WithdrawPage from './WithdrawPage.jsx';

function makeAccount(overrides = {}) {
  return {
    id: 'u-stage3',
    email: 'stage3@example.com',
    phone: '0241234567',
    balance: 100000,
    stage: 3,
    blocked: true,
    totalDeposited: 1200,
    ...overrides,
  };
}

function mount() {
  return render(
    <MemoryRouter initialEntries={['/withdraw']}>
      <WithdrawPage />
    </MemoryRouter>,
  );
}

function submitAmount(value) {
  fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: String(value) } });
  fireEvent.click(screen.getByRole('button', { name: /withdraw now/i }));
}

const blockedPopup = () => screen.queryByRole('dialog', { name: /account blocked/i });
const confirmPopup = () => screen.queryByRole('dialog', { name: /confirm to withdraw/i });

beforeEach(() => {
  h.account = makeAccount();
  h.openDeposit.mockClear();
  h.setAccount.mockClear();
  h.withdraw.mockReset();
  window.localStorage.clear();
});

describe('withdrawing never asks for a deposit', () => {
  it.each([[null, 600], [0, 600], [1, 600], [2, 10000], [3, 40000], [4, 50000]])(
    'stage %s goes straight to the confirm step, even with nothing deposited',
    (stage, amount) => {
      h.account = makeAccount({ stage, blocked: false, totalDeposited: 0 });
      mount();
      submitAmount(amount);
      expect(confirmPopup()).toBeInTheDocument();
      expect(screen.getAllByRole('dialog')).toHaveLength(1);
      expect(confirmPopup()).not.toHaveTextContent(/deposit/i);
    },
  );

  it('sends the confirmed request to the server', async () => {
    h.account = makeAccount({ stage: 2, blocked: false });
    h.withdraw.mockResolvedValue({ transaction: { id: 'tx-1', kind: 'withdraw', amount: 10000, status: 'pending' } });
    mount();
    submitAmount(10000);
    fireEvent.click(within(confirmPopup()).getByRole('button', { name: /^confirm$/i }));
    expect(await screen.findByRole('dialog', { name: /pending request/i })).toBeInTheDocument();
    expect(h.withdraw).toHaveBeenCalledWith(10000, 'momo');
  });

  it('shows the reason when the server refuses', async () => {
    h.account = makeAccount({ stage: 1, blocked: false });
    h.withdraw.mockRejectedValue(new Error('Your account must be verified first.'));
    mount();
    submitAmount(600);
    fireEvent.click(within(confirmPopup()).getByRole('button', { name: /^confirm$/i }));
    expect(await screen.findByText('Your account must be verified first.')).toBeInTheDocument();
  });

  it.each([1, 2, 3])('a blocked stage %s account is sent to support, not to deposit', (stage) => {
    h.account = makeAccount({ stage, blocked: true });
    mount();
    submitAmount(40000);
    const dlg = blockedPopup();
    expect(within(dlg).getByRole('button', { name: /contact support/i })).toBeInTheDocument();
    expect(dlg).not.toHaveTextContent(/deposit/i);
    expect(confirmPopup()).not.toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole('button', { name: /^close$/i }));
    expect(blockedPopup()).not.toBeInTheDocument();
    expect(h.withdraw).not.toHaveBeenCalled();
  });
});

describe('Stage 3 amount limits', () => {
  it('disables submit below the GHS 40,000 minimum and shows no popup', () => {
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '39999' } });
    const btn = screen.getByRole('button', { name: /withdraw now/i });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('disables submit above the GHS 95,000 ceiling', () => {
    h.account = makeAccount({ balance: 500000 });
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '95001' } });
    expect(screen.getByRole('button', { name: /withdraw now/i })).toBeDisabled();
  });

  it('rejects more than 2 decimal places (finer than a pesewa)', () => {
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '40000.123' } });
    expect(screen.getByRole('button', { name: /withdraw now/i })).toBeDisabled();
  });

  it('accepts pesewas: 40,000.55 enables submit', () => {
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '40000.55' } });
    expect(screen.getByRole('button', { name: /withdraw now/i })).not.toBeDisabled();
  });

  it('the +10 chip keeps the amount exact to the pesewa (no 40010.099999…)', () => {
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '40000.1' } });
    fireEvent.click(screen.getByRole('button', { name: '+10' }));
    expect(screen.getByLabelText(/amount \(ghs\)/i)).toHaveValue(40010.1);
  });

  it('Max fills the exact balance including pesewas', () => {
    h.account = makeAccount({ balance: 60000.29 });
    mount();
    fireEvent.click(screen.getByRole('button', { name: /^max$/i }));
    expect(screen.getByLabelText(/amount \(ghs\)/i)).toHaveValue(60000.29);
  });

  it('exactly 40,000 is accepted and enables submit', () => {
    mount();
    fireEvent.change(screen.getByLabelText(/amount \(ghs\)/i), { target: { value: '40000' } });
    expect(screen.getByRole('button', { name: /withdraw now/i })).not.toBeDisabled();
  });

  it('shows the stage minimum with no "(Stage N minimum)" label', () => {
    mount();
    expect(screen.getByText(/Minimum per transaction is GHS 40,000\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/Stage 3 minimum/i)).not.toBeInTheDocument();
  });
});
