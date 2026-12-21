// components/reminders/ReminderWebhookCard.test.tsx
// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectNoAxeViolations } from '@/tests/a11y/axe';
import { ReminderWebhookCard } from './ReminderWebhookCard';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const base = {
  reminderId: 'r1',
  appUrl: 'https://hm.example',
  onRevoke: vi.fn(async () => ({ ok: true as const, data: undefined })),
};

describe('ReminderWebhookCard', () => {
  it('off: offers to enable, and shows the URL once after enabling', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'TOKEN123' } }));
    const { container } = render(
      <ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />,
    );
    await expectNoAxeViolations(container);

    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ reminderId: 'r1' }));
    expect(
      await screen.findByDisplayValue('https://hm.example/api/reminders/hooks/TOKEN123'),
    ).toBeInTheDocument();
    expect(screen.getByText(/won.t be shown again/i)).toBeInTheDocument();
    expect(screen.getByText(/rest_command:/)).toBeInTheDocument();
  });

  it('on: shows metadata and never a URL', () => {
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        webhook={{ createdByName: 'Oliver', createdLabel: 'Dec 21, 2026', lastUsedLabel: null }}
      />,
    );
    expect(screen.getByText(/Enabled by Oliver/)).toBeInTheDocument();
    expect(screen.getByText(/never used/i)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/\/api\/reminders\/hooks\//)).not.toBeInTheDocument();
  });

  it('on: revoke asks for confirmation, then calls onRevoke', async () => {
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        webhook={{
          createdByName: 'Oliver',
          createdLabel: 'Dec 21, 2026',
          lastUsedLabel: 'Dec 22, 2026',
        }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke webhook' }));
    await waitFor(() => expect(base.onRevoke).toHaveBeenCalledWith({ reminderId: 'r1' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('on: regenerate closes the dialog and reveals the new URL', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'NEWTOKEN' } }));
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={onCreate}
        webhook={{ createdByName: 'Oliver', createdLabel: 'Dec 21, 2026', lastUsedLabel: null }}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Regenerate URL' }));
    expect(
      await screen.findByDisplayValue('https://hm.example/api/reminders/hooks/NEWTOKEN'),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('shows the action error', async () => {
    const onCreate = vi.fn(async () => ({ ok: false as const, formError: 'Not found' }));
    const { toast } = await import('sonner');
    render(<ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />);
    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not found'));
  });
});
