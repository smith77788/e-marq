import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Loader2, Store } from "lucide-react";
import { toast } from "sonner";
import { Button, type ButtonProps } from "@/components/ui/button";
import { ensureDemoSession } from "@/lib/demo/client";

export const DEMO_CTA = "Подивитись на реальному прикладі магазину";

type Props = Pick<ButtonProps, "variant" | "size" | "className" | "disabled">;

/** One click, with or without an account, to a working demo shop. */
export function DemoStartButton({ variant = "outline", ...props }: Props) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  async function open() {
    setBusy(true);
    try {
      if (await ensureDemoSession()) {
        await navigate({ to: "/demo" });
      } else {
        toast.info("Щоб відкрити демо-магазин, створіть безкоштовний акаунт. Картка не потрібна.");
        await navigate({ to: "/signup", search: { next: "demo" } });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Не вдалося відкрити демо.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      {...props}
      type="button"
      variant={variant}
      disabled={props.disabled || busy}
      onClick={() => void open()}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Store />}
      {DEMO_CTA}
    </Button>
  );
}
