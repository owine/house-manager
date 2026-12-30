'use client';
import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useTransition } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import type { z } from 'zod';
import { CategoryIcon } from '@/components/items/CategoryIcon';
import { ItemMetadataFields } from '@/components/items/ItemMetadataFields';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { applyActionFieldErrors } from '@/lib/forms/helpers';
import { type CreateItemInput, createItemSchema } from '@/lib/items/schema';
import { stripReservedMetadata } from '@/lib/metadata/reserved-keys';
import type { ActionResult } from '@/lib/result';
import type { Category } from '@/lib/zenstack/models';

// Use z.input so purchaseDate stays as string in form state (resolver coerces via z.coerce.date)
type ItemFormValues = z.input<typeof createItemSchema>;

type SystemOption = { id: string; name: string };

type Props = {
  categories: Category[];
  systems?: SystemOption[];
  /**
   * If the item being edited is currently assigned to an archived system,
   * pass that system's `{ id, name }` here. It will be rendered as a disabled,
   * pre-selected option so the user can keep or unset it without re-selecting
   * an archived target.
   */
  currentArchivedSystem?: SystemOption | null;
  defaultValues?: Partial<CreateItemInput & { id: string }>;
  action: (
    input: CreateItemInput | (CreateItemInput & { id: string }),
  ) => Promise<ActionResult<{ id: string }>>;
  submitLabel: string;
};

const NO_SYSTEM_VALUE = '__none__';

export function ItemForm({
  categories,
  systems = [],
  currentArchivedSystem = null,
  defaultValues,
  action,
  submitLabel,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const form = useForm<ItemFormValues>({
    resolver: zodResolver(createItemSchema),
    defaultValues: {
      name: '',
      categorySlug: '',
      ...defaultValues,
      // Reserved keys (`_provenance`) are server-owned — updateItem re-attaches
      // the stored ones. Stripped from the FIELD VALUE, not just the textarea:
      // see stripReservedMetadata. `undefined` → `{}`, the old default.
      metadata: stripReservedMetadata(defaultValues?.metadata),
    },
  });

  const {
    handleSubmit,
    setError,
    watch,
    setValue,
    formState: { errors },
  } = form;

  const formError = (errors as { root?: { message?: string } }).root?.message;
  const watchedCategorySlug = watch('categorySlug');

  // Reset metadata when the category *changes* so previous-category values
  // don't leak.
  //
  // The ref guard is load-bearing. A useEffect keyed on a watched value also
  // fires on mount, and `watchedCategorySlug` is populated from `defaultValues`
  // on the first render — so the previous `!== undefined` check passed
  // immediately and wiped the stored metadata of every item opened in the edit
  // form. An untouched save then submitted `metadata: {}`, destroying
  // applianceType, capacities, colour, everything.
  //
  // It went unnoticed because the shadcn Select for the discriminator holds its
  // own uncontrolled value, so the form still *looked* populated on screen while
  // the submitted payload was empty. See the regression test in ItemForm.test.tsx.
  const prevCategorySlug = useRef(watchedCategorySlug);
  useEffect(() => {
    if (prevCategorySlug.current === watchedCategorySlug) return;
    prevCategorySlug.current = watchedCategorySlug;
    setValue('metadata', {});
  }, [watchedCategorySlug, setValue]);

  const onSubmit = handleSubmit((data) => {
    startTransition(async () => {
      const payload = defaultValues?.id ? { ...data, id: defaultValues.id } : data;
      const result = await action(payload as unknown as CreateItemInput);
      if (!result.ok) {
        const applied = applyActionFieldErrors(setError, result);
        if (result.formError) setError('root', { message: result.formError });
        if (!applied && !result.formError) toast.error('Failed to save item');
        return;
      }
      const isEdit = !!defaultValues?.id;
      toast.success(isEdit ? 'Item updated' : 'Item created');
      const target = isEdit
        ? `/items/${result.data.id}`
        : `/items/${result.data.id}/suggest-after-create`;
      router.push(target);
    });
  });

  return (
    <Form {...form}>
      <form onSubmit={onSubmit} className="space-y-6">
        {formError && (
          <p className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
            {formError}
          </p>
        )}

        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Name</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="categorySlug"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Category</FormLabel>
              <Select
                items={categories.map((cat) => ({
                  label: (
                    <span className="flex items-center gap-2">
                      <CategoryIcon name={cat.icon} />
                      {cat.name}
                    </span>
                  ),
                  value: cat.slug,
                }))}
                onValueChange={field.onChange}
                value={field.value ?? ''}
              >
                <FormControl>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="— select category —" />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {categories.map((cat) => (
                    <SelectItem key={cat.id} value={cat.slug}>
                      <span className="flex items-center gap-2">
                        <CategoryIcon name={cat.icon} />
                        {cat.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="systemId"
          render={({ field }) => {
            const current = typeof field.value === 'string' ? field.value : null;
            const selectValue = current ?? NO_SYSTEM_VALUE;
            const systemItems: Array<{ label: string; value: string; disabled?: boolean }> = [
              { label: '(none)', value: NO_SYSTEM_VALUE },
              ...(currentArchivedSystem
                ? [
                    {
                      label: `${currentArchivedSystem.name} (archived)`,
                      value: currentArchivedSystem.id,
                      disabled: true,
                    },
                  ]
                : []),
              ...systems.map((s) => ({ label: s.name, value: s.id })),
            ];
            return (
              <FormItem>
                <FormLabel>System (optional)</FormLabel>
                <Select
                  items={systemItems}
                  onValueChange={(v) => field.onChange(v === NO_SYSTEM_VALUE ? null : v)}
                  value={selectValue}
                >
                  <FormControl>
                    <SelectTrigger className="w-full" data-testid="item-form-system-trigger">
                      <SelectValue placeholder="(none)" />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    {systemItems.map((it) => (
                      <SelectItem key={it.value} value={it.value} disabled={it.disabled}>
                        {it.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FormMessage />
              </FormItem>
            );
          }}
        />

        <FormField
          control={form.control}
          name="location"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Location</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="manufacturer"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Manufacturer</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="model"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Model</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="serialNumber"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Serial number</FormLabel>
              <FormControl>
                <Input {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="purchaseDate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Purchase date</FormLabel>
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
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="purchasePrice"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Purchase price</FormLabel>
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
                    field.onChange(v === '' ? undefined : Number(v));
                  }}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="notes"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Notes (markdown)</FormLabel>
              <FormControl>
                <Textarea rows={6} {...field} value={field.value ?? ''} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        {watchedCategorySlug && <ItemMetadataFields slug={watchedCategorySlug} />}

        <Button type="submit" disabled={pending}>
          {pending ? 'Saving…' : submitLabel}
        </Button>
      </form>
    </Form>
  );
}
