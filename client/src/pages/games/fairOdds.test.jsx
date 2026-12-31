// Each game must decide a round with one fair draw. Every equally likely draw
// is played once, so the number of wins has to match the odds the player sees.
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const h = vi.hoisted(() => ({ adjustBalance: vi.fn() }));
vi.mock('../../providers/AccountProvider.jsx', () => ({
  useAccount: () => ({ account: { balance: 100 }, adjustBalance: h.adjustBalance, openDeposit: vi.fn() }),
  useToast: () => ({ toast: vi.fn() }),
}));

import DicePage from './DicePage.jsx';
import RedBlackPage from './RedBlackPage.jsx';
import Spin2WinPage from './Spin2WinPage.jsx';

beforeEach(() => { vi.useFakeTimers(); h.adjustBalance.mockClear(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function winsOverEveryDraw(outcomes, button) {
  const random = vi.spyOn(Math, 'random');
  for (let i = 0; i < outcomes; i++) {
    random.mockReturnValue((i + 0.5) / outcomes);
    fireEvent.click(screen.getByRole('button', { name: button }));
    act(() => { vi.advanceTimersByTime(1000); });
  }
  return h.adjustBalance.mock.calls.filter(([delta]) => delta > 0).length;
}

it('Dice wins exactly as often as the win chance on screen', () => {
  render(<MemoryRouter><DicePage /></MemoryRouter>);
  expect(screen.getByText('49.00%')).toBeInTheDocument();
  expect(winsOverEveryDraw(100, 'Roll Dice')).toBe(49);
  fireEvent.click(screen.getByRole('button', { name: 'Roll Under' }));
  h.adjustBalance.mockClear();
  expect(screen.getByText('50.00%')).toBeInTheDocument();
  expect(winsOverEveryDraw(100, 'Roll Dice')).toBe(50);
});

it('Red Black wins half the time on either colour', () => {
  render(<MemoryRouter><RedBlackPage /></MemoryRouter>);
  expect(winsOverEveryDraw(100, 'RED')).toBe(50);
  h.adjustBalance.mockClear();
  expect(winsOverEveryDraw(100, 'BLACK')).toBe(50);
});

it('Spin2Win pays a red bet on 18 of the 37 numbers', () => {
  render(<MemoryRouter><Spin2WinPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'RED' }));
  expect(winsOverEveryDraw(37, /^Spin ·/)).toBe(18);
});
