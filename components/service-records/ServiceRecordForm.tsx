'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import {
  PendingAttachmentsField,
  type StagedAttachments,
} from '@/components/service-records/PendingAttachmentsField';
import { VendorAutocomplete } from '@/components/service-records/VendorAutocomplete';
import {
  type AvailableItem,
  type AvailablePart,
  type AvailableSystem,
  TargetsPicker,
} from '@/components/targets/TargetsPicker';
import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { addAttachmentLink, uploadAttachment } from '@/lib/attachments/actions';
import { applyActionFieldErrors } from '@/lib/forms/helpers';
import type { ActionResult } from '@/lib/result';
import type { CreateServiceRecordInput } from '@/lib/service-records/schema';
import type { PartTargetInput } from '@/lib/targets/schema';

const formSchema = z.object({
  selfPerformed: z.boolean().default(false),
  vendorId: z.string().min(1).optional(),
  performedOn: z.coerce.date(),
  // .nullable() outermost, so null is accepted before coercion can turn it into 0.
  cost: z.coerce.number().nonnegative().optional().nullable(),
  summary: z.string().min(1, 'Summary is required').max(200),
  notes: z.string().max(20_000).optional(),
});

type ServiceRecordFormValues = z.input<typeof formSchema>;

type FormDefaults = {
  id?: string;
  selfPerformed?: boolean;
  vendorId?: string;
  performedOn?: Date | string;
  cost?: number;
  summary?: string;
  notes?: string;
};

type Props = {
  vendors: { id: string; name: string }[];
  availableItems: AvailableItem[];
  availableSystems: AvailableSystem[];
  availableParts?: AvailablePart[];
  /** Pre-seeded targets used both for "create from item/system/part page" and edit. */
  initialTargets?: PartTargetInput[];
  defaultValues?: FormDefaults;
  action: (
    input: CreateServiceRecordInput | (CreateServiceRecordInput & { id: string }),
  ) => Promise<ActionResult<{ id: string }>>;
  submitLabel: string;
};

export function ServiceRecordForm({
  vendors,
  availableItems,
  availableSystems,
  availableParts,
  initialTargets,
  defaultValues,
  action,
  submitLabel,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [targets, setTargets] = useState<PartTargetInput[]>(initialTargets ?? []);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [staged, setStaged] = useState<StagedAttachments>({ files: [], links: [] });

  const performedOnDefault = defaultValues?.performedOn
    ? defaultValues.performedOn instanceof Date
      ? defaultValues.performedOn.toISOString().slice(0, 10)
      : String(defaultValues.performedOn)
    : ('' as unknown as Date);

  const form = useForm<ServiceRecordFormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      selfPerformed: defaultValues?.selfPerformed ?? false,
      vendorId: defaultValues?.vendorId ?? undefined,
      cost: defaultValues?.cost ?? undefined,
      summary: defaultValues?.summary ?? '',
      notes: defaultValues?.notes ?? '',
      performedOn: performedOnDefault,
    },
  });

  const {
    control,
    handleSubmit,
    setError,
    formState: { errors },
  } = form;

  const formError = (errors as { root?: { message?: string } }).root?.message;
  const selfPerformed = form.watch('selfPerformed');

  const onSubmit = handleSubmit((formData) => {
    // The Zod schema enforces "vendor OR at least one target". Pre-flight
    // here mirrors that rule so the user gets feedback without the
    // round-trip when both are empty.
    const hasVendor = Boolean((formData as { vendorId?: string }).vendorId);
    const isSelf = Boolean((formData as { selfPerformed?: boolean }).selfPerformed);
    if (!hasVendor && !isSelf && targets.length === 0) {
      setTargetsError(
        'Pick a vendor, a self-performed marker, or at least one item, system, or part',
      );
      return;
    }
    setTargetsError(null);
    startTransition(async () => {
      const payload: CreateServiceRecordInput & { id?: string } = {
        ...(formData as CreateServiceRecordInput),
        targets,
        ...(defaultValues?.id ? { id: defaultValues.id } : {}),
      };
      const result = await action(payload as CreateServiceRecordInput & { id: string });
      if (!result.ok) {
        const applied = applyActionFieldErrors(setError, result);
        if (result.formError) setError('root', { message: result.formError });
        if (!applied && !result.formError) toast.error('Failed to save service record');
        return;
      }
      const newId = result.data.id;
      let failures = 0;
      for (const file of staged.files) {
        const fd = new FormData();
        fd.set('parentType', 'serviceRecord');
        fd.set('parentId', newId);
        fd.set('file', file);
        const r = await uploadAttachment(fd);
        if (!r.ok) failures++;
      }
      for (const link of staged.links) {
        const fd = new FormData();
        fd.set('parentType', 'serviceRecord');
        fd.set('parentId', newId);
        fd.set('externalUrl', link.url);
        if (link.label) fd.set('displayLabel', link.label);
        const r = await addAttachmentLink(fd);
        if (!r.ok) failures++;
      }
      const isEdit = !!defaultValues?.id;
      toast.success(isEdit ? 'Service record updated' : 'Service record created');
      if (failures > 0)
        toast.error(`${failures} attachment(s) failed — add them from the record page.`);
      router.push(`/service/${newId}`);
    });
  });

  const handleTargetsChange = (next: PartTargetInput[]) => {
    setTargets(next);
    if (next.length > 0 && targetsError) setTargetsError(null);
  };

  return (
    <Form {...form}>
      <form onSubmit={onSubmit} className="space-y-6">
        {formError && (
          <p className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
            {formError}
          </p>
        )}

        <FormItem>
          <FormLabel>Targets</FormLabel>
          <TargetsPicker
            value={targets}
            onChange={handleTargetsChange}
            availableItems={availableItems}
            availableSystems={availableSystems}
            availableParts={availableParts}
            allowParts
          />
          {targetsError && (
            <p className="text-sm text-destructive" role="alert">
              {targetsError}
            </p>
          )}
        </FormItem>

        <FormItem>
          <div className="flex items-center gap-2">
            <Switch
              id="self-performed"
              checked={Boolean(selfPerformed)}
              onCheckedChange={(v) => {
                form.setValue('selfPerformed', v);
                if (v) form.setValue('vendorId', undefined);
              }}
            />
            <FormLabel htmlFor="self-performed" className="font-normal">
              Self-performed
            </FormLabel>
          </div>
          <p className="text-sm text-muted-foreground">
            Logging work you did yourself? Turn this on and skip the vendor.
          </p>
        </FormItem>

        <FormField
          control={control}
          name="vendorId"
          render={() => (
            <FormItem>
              <FormLabel>Vendor (optional)</FormLabel>
              <FormControl>
                <VendorAutocomplete
                  name="vendorId"
                  label=""
                  options={vendors}
                  disabled={Boolean(selfPerformed)}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={control}
          name="performedOn"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Performed on</FormLabel>
              <FormControl>
                <Input
                  type="date"
                  className="w-40"
                  name={field.name}
                  ref={field.ref}
                  onBlur={field.onBlur}
                  disabled={field.disabled}
                  value={
                    field.value instanceof Date
                      ? field.value.toISOString().slice(0, 10)
                      : typeof field.value === 'string'
                        ? field.value
                        : ''
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    field.onChange(v === '' ? undefined : v);
                  }}
                  required
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={control}
          name="cost"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Cost (USD)</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  className="w-32"
                  step="0.01"
                  min="0"
                  name={field.name}
                  ref={field.ref}
                  onBlur={field.onBlur}
                  disabled={field.disabled}
                  value={typeof field.value === 'number' ? field.value : ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    // null, not undefined: Prisma's update skips undefined, so a
                    // cleared cost would keep its old value.
                    field.onChange(v === '' ? null : Number(v));
                  }}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={control}
          name="summary"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Summary</FormLabel>
              <FormControl>
                <Input {...field} required value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={control}
          name="notes"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Notes (markdown)</FormLabel>
              <FormControl>
                <Textarea rows={10} {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        {!defaultValues?.id && (
          <FormItem>
            <FormLabel>Attachments</FormLabel>
            <PendingAttachmentsField onChange={setStaged} />
          </FormItem>
        )}

        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : submitLabel}
        </Button>
      </form>
    </Form>
  );
}
