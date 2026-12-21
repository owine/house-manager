// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ActionResult } from '@/lib/result';
import type { CreateServiceRecordInput } from '@/lib/service-records/schema';
import { expectNoAxeViolations } from '@/tests/a11y/axe';
import { ServiceRecordForm } from './ServiceRecordForm';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/attachments/actions', () => ({
  uploadAttachment: vi.fn(async () => ({ ok: true, data: { id: 'att1' } })),
  addAttachmentLink: vi.fn(async () => ({ ok: true, data: { id: 'att1' } })),
}));

afterEach(() => {
  cleanup();
  pushMock.mockClear();
});

function makeAction(result: ActionResult<{ id: string }>) {
  return vi.fn<
    (
      input: CreateServiceRecordInput | (CreateServiceRecordInput & { id: string }),
    ) => Promise<ActionResult<{ id: string }>>
  >(async () => result);
}

const availableItems = [
  { id: 'i1', name: 'Furnace blower', categoryName: 'HVAC', archivedAt: null },
  { id: 'i2', name: 'Dishwasher', categoryName: 'Kitchen', archivedAt: null },
];
const availableSystems = [
  {
    id: 's1',
    name: 'HVAC system',
    kind: 'hvac',
    items: [{ id: 'i1', archivedAt: null }],
  },
];

const availableParts = [
  { id: 'p1', name: '20x25x1 furnace filter', kind: 'AIR_FILTER', archivedAt: null },
];

async function fillRequired(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(/^Performed on$/), '2026-01-15');
  await user.type(screen.getByLabelText(/^Summary$/), 'Annual tune-up');
}

describe('ServiceRecordForm with TargetsPicker', () => {
  it('renders an empty TargetsPicker when no initialTargets passed', () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[]}
        action={action}
        submitLabel="Save record"
      />,
    );
    // No selected chips visible
    expect(screen.queryByTestId('targets-picker-chips')).not.toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[{ id: 'v1', name: 'GreenLawn LLC' }]}
        action={action}
        submitLabel="Save record"
      />,
    );
    await expectNoAxeViolations();
  });

  it('pre-seeds the picker from initialTargets', () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[]}
        initialTargets={[{ itemId: 'i1' }]}
        action={action}
        submitLabel="Save record"
      />,
    );
    const chips = screen.getByTestId('targets-picker-chips');
    expect(chips).toHaveTextContent('Furnace blower');
  });

  it('blocks submit and surfaces an error when no vendor and no targets are selected', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[]}
        action={action}
        submitLabel="Save record"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save record' }));

    await waitFor(() => {
      expect(
        screen.getByText(/pick a vendor.*at least one item, system, or part/i),
      ).toBeInTheDocument();
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('submits with targets: [{ itemId }] when one item is selected', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-new' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[]}
        initialTargets={[{ itemId: 'i2' }]}
        action={action}
        submitLabel="Save record"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save record' }));

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({
      targets: [{ itemId: 'i2' }],
      summary: 'Annual tune-up',
    });
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/service/sr-new'));
  });

  it('submits with vendor only and zero targets (e.g. landscaping)', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-vendor-only' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        vendors={[{ id: 'v1', name: 'GreenLawn LLC' }]}
        defaultValues={{ vendorId: 'v1' }}
        action={action}
        submitLabel="Save record"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save record' }));

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({
      targets: [],
      vendorId: 'v1',
      summary: 'Annual tune-up',
    });
  });

  // Same silent-delete guard as ReminderForm: seeded part target, untouched
  // save, assert the SUBMITTED PAYLOAD still carries it.
  it('resubmits a seeded part target when the form is saved untouched', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        availableParts={availableParts}
        vendors={[]}
        initialTargets={[{ partId: 'p1' }]}
        defaultValues={{ id: 'sr-1' }}
        action={action}
        submitLabel="Save changes"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({ targets: [{ partId: 'p1' }] });
  });

  // Must be null, not undefined: Prisma's update ignores undefined, so a
  // cleared cost would silently keep its old value.
  it('submits null for a cleared cost', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-1' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        availableParts={availableParts}
        vendors={[]}
        defaultValues={{
          id: 'sr-1',
          selfPerformed: true,
          performedOn: '2026-01-15',
          summary: 'Annual tune-up',
          cost: 120,
        }}
        action={action}
        submitLabel="Save changes"
      />,
    );

    await user.clear(screen.getByLabelText(/^Cost \(USD\)$/));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({ cost: null });
  });

  it('offers parts in the picker and submits a newly-checked part target', async () => {
    const action = makeAction({ ok: true, data: { id: 'sr-new' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={availableSystems}
        availableParts={availableParts}
        vendors={[]}
        action={action}
        submitLabel="Save record"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: /^Parts/ }));
    await user.click(
      within(screen.getByTestId('targets-picker-parts-list')).getByRole('checkbox', {
        name: /20x25x1 furnace filter/,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Save record' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({ targets: [{ partId: 'p1' }] });
  });

  it('submits with targets: [{ systemId }] when only a system is selected', async () => {
    // Use a system with no component items so auto-expand stays single-target.
    const action = makeAction({ ok: true, data: { id: 'sr-new' } });
    const user = userEvent.setup();
    render(
      <ServiceRecordForm
        availableItems={availableItems}
        availableSystems={[{ id: 's2', name: 'Plumbing', kind: 'plumbing', items: [] }]}
        vendors={[]}
        initialTargets={[{ systemId: 's2' }]}
        action={action}
        submitLabel="Save record"
      />,
    );
    await fillRequired(user);
    await user.click(screen.getByRole('button', { name: 'Save record' }));

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[0]).toMatchObject({
      targets: [{ systemId: 's2' }],
    });
  });
});
