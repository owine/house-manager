// components/reminders/ReminderWebhookCard.tsx
'use client';
import { Check, Copy, Webhook } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import type { ActionResult } from '@/lib/result';

type WebhookMeta = {
  createdByName: string;
  createdLabel: string;
  lastUsedLabel: string | null;
};

type Props = {
  reminderId: string;
  appUrl: string;
  webhook: WebhookMeta | null;
  onCreate: (input: unknown) => Promise<ActionResult<{ token: string }>>;
  onRevoke: (input: unknown) => Promise<ActionResult>;
};

function haSnippet(): string {
  return [
    '# configuration.yaml (put the URL above in secrets.yaml as house_manager_webhook)',
    'rest_command:',
    '  complete_reminder:',
    '    url: !secret house_manager_webhook',
    '    method: POST',
    '    content_type: application/json',
    `    payload: '{"notes": {{ (notes | default("")) | to_json }}}'`,
  ].join('\n');
}

export function ReminderWebhookCard({ reminderId, appUrl, webhook, onCreate, onRevoke }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const url = revealedToken ? `${appUrl}/api/reminders/hooks/${revealedToken}` : null;

  function create() {
    startTransition(async () => {
      const res = await onCreate({ reminderId });
      if (!res.ok) {
        toast.error(res.formError ?? 'Could not create webhook');
        return;
      }
      setRevealedToken(res.data.token);
      router.refresh();
    });
  }

  function revoke() {
    startTransition(async () => {
      const res = await onRevoke({ reminderId });
      if (!res.ok) {
        toast.error(res.formError ?? 'Could not revoke webhook');
        return;
      }
      setRevealedToken(null);
      toast.success('Webhook revoked');
      router.refresh();
    });
  }

  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('Could not copy');
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm font-medium">
          <Webhook className="h-4 w-4" /> Webhook
        </CardTitle>
        <CardDescription>
          Let an automation (e.g. Home Assistant) mark this complete with a POST request.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {url && (
          <div className="space-y-2">
            <div className="flex items-stretch gap-2">
              <Input
                readOnly
                value={url}
                className="flex-1 font-mono text-xs"
                aria-label="Webhook URL"
              />
              <Button type="button" variant="outline" onClick={copy}>
                {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                {copied ? 'Copied!' : 'Copy'}
              </Button>
            </div>
            <p className="text-muted-foreground">
              Copy it now: it won't be shown again. Anyone with this URL can complete this reminder.
            </p>
            <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{haSnippet()}</pre>
          </div>
        )}

        {webhook ? (
          <>
            <p className="text-muted-foreground">
              Enabled by {webhook.createdByName} on {webhook.createdLabel} ·{' '}
              {webhook.lastUsedLabel ? `last used ${webhook.lastUsedLabel}` : 'never used'}
            </p>
            <div className="flex gap-2">
              <ConfirmButton
                label="Regenerate"
                title="Regenerate webhook URL?"
                description="The current URL stops working immediately. Update your automation with the new one."
                confirmLabel="Regenerate URL"
                disabled={pending}
                onConfirm={create}
              />
              <ConfirmButton
                label="Revoke"
                title="Revoke webhook?"
                description="The URL stops working immediately. You can enable a new one later."
                confirmLabel="Revoke webhook"
                disabled={pending}
                onConfirm={revoke}
              />
            </div>
          </>
        ) : (
          !url && (
            <Button type="button" variant="outline" onClick={create} disabled={pending}>
              Enable webhook
            </Button>
          )
        )}
      </CardContent>
    </Card>
  );
}

// AlertDialogAction is a plain <Button> and does NOT close the dialog
// (components/ui/alert-dialog.tsx). Control `open` and close it on confirm,
// the same pattern as components/systems/DeleteSystemButton.tsx. Otherwise
// Regenerate leaves the modal sitting over the URL it just revealed.
function ConfirmButton(props: {
  label: string;
  title: string;
  description: string;
  confirmLabel: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger
        render={<Button type="button" variant="outline" disabled={props.disabled} />}
      >
        {props.label}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{props.title}</AlertDialogTitle>
          <AlertDialogDescription>{props.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              setOpen(false);
              props.onConfirm();
            }}
          >
            {props.confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
