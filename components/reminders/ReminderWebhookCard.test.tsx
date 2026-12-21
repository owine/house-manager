// components/reminders/ReminderWebhookCard.test.tsx
// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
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
  vi.useRealTimers();
});

const activeWebhook = {
  createdByName: 'Oliver',
  createdLabel: 'Dec 21, 2026',
  lastUsedLabel: null,
  active: true,
};

/** Enable the webhook so the one-time URL (and its Copy button) is on screen. */
async function revealUrl(user: ReturnType<typeof userEvent.setup>) {
  const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'TOKEN123' } }));
  render(<ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />);
  await user.click(screen.getByRole('button', { name: 'Enable webhook' }));
  await screen.findByDisplayValue('https://hm.example/api/reminders/hooks/TOKEN123');
}

const base = {
  reminderId: 'r1',
  reminderTitle: 'Water main',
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
        webhook={{
          createdByName: 'Oliver',
          createdLabel: 'Dec 21, 2026',
          lastUsedLabel: null,
          active: true,
        }}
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
          active: true,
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
        webhook={{
          createdByName: 'Oliver',
          createdLabel: 'Dec 21, 2026',
          lastUsedLabel: null,
          active: true,
        }}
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

  it('inactive: warns that calls 404 instead of "Enabled by"', () => {
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        webhook={{
          createdByName: 'Oliver',
          createdLabel: 'Dec 21, 2026',
          lastUsedLabel: null,
          active: false,
        }}
      />,
    );
    expect(
      screen.getByText(
        'Inactive: Oliver no longer owns this reminder, so calls return 404. Regenerate to re-enable.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Enabled by/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
  });

  it('derives the HA names from the reminder title', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'T' } }));
    render(
      <ReminderWebhookCard
        {...base}
        reminderTitle="Exercise water main valve!"
        webhook={null}
        onCreate={onCreate}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));
    const pre = await screen.findByText(/rest_command:/);
    expect(pre.textContent).toContain('complete_exercise_water_main_valve:');
    expect(pre.textContent).toContain(
      'authorization: !secret house_manager_exercise_water_main_valve',
    );
    expect(pre.textContent).toContain('house_manager_exercise_water_main_valve: "Bearer T"');
    // The token rides in the header, never in the URL HA logs on failure.
    expect(pre.textContent).toContain('url: https://hm.example/api/reminders/hooks\n');
    expect(pre.textContent).toContain(
      `payload: '{"notes": {{ (notes | default("")) | to_json }}}'`,
    );
  });

  it('copy: writes the URL to the clipboard, then the label reverts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await revealUrl(user);
    // userEvent.setup() installs a clipboard stub on navigator; spy on that one.
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');

    await user.click(screen.getByRole('button', { name: 'Copy' }));

    expect(writeText).toHaveBeenCalledWith('https://hm.example/api/reminders/hooks/TOKEN123');
    expect(await screen.findByRole('button', { name: 'Copied!' })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2000));
    expect(await screen.findByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('copy: a clipboard failure toasts instead of claiming success', async () => {
    const { toast } = await import('sonner');
    const user = userEvent.setup();
    await revealUrl(user);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));

    await user.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not copy'));
    expect(screen.queryByRole('button', { name: 'Copied!' })).not.toBeInTheDocument();
  });

  it('falls back to a generic error when create returns no message', async () => {
    const { toast } = await import('sonner');
    const onCreate = vi.fn(async () => ({ ok: false as const }));
    render(<ReminderWebhookCard {...base} webhook={null} onCreate={onCreate} />);
    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not create webhook'));
    expect(screen.queryByDisplayValue(/\/api\/reminders\/hooks\//)).not.toBeInTheDocument();
  });

  it.each([
    ['the action error', { ok: false as const, formError: 'Not found' }, 'Not found'],
    ['a generic error', { ok: false as const }, 'Could not revoke webhook'],
  ])('a failed revoke shows %s and keeps the card enabled', async (_, result, message) => {
    const { toast } = await import('sonner');
    const onRevoke = vi.fn(async () => result);
    render(
      <ReminderWebhookCard
        {...base}
        onCreate={vi.fn()}
        onRevoke={onRevoke}
        webhook={activeWebhook}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke webhook' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(toast.success).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('names the HA command "reminder" when the title has no letters or digits', async () => {
    const onCreate = vi.fn(async () => ({ ok: true as const, data: { token: 'T' } }));
    render(
      <ReminderWebhookCard {...base} reminderTitle="!!!" webhook={null} onCreate={onCreate} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Enable webhook' }));
    const pre = await screen.findByText(/rest_command:/);
    expect(pre.textContent).toContain('complete_reminder:');
    expect(pre.textContent).toContain('!secret house_manager_reminder');
  });
});
