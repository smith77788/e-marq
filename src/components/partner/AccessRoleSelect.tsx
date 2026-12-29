import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type AccessChoice = "none" | "member" | "admin";

const HINTS: Record<AccessChoice, string> = {
  none: "Партнер не бачить ні замовлень, ні клієнтів, ні налаштувань.",
  member:
    "Партнер бачить і редагує товари, ціни, замовлення, клієнтів та API-ключі. Погоджувати рекомендації й керувати командою він не може.",
  admin:
    "Партнер керує магазином нарівні з вами: погоджує рекомендації, змінює ціни та підключення. Передати магазин іншому власнику він не може.",
};

export function AccessRoleSelect({
  value,
  onChange,
  disabled,
}: {
  value: AccessChoice;
  onChange: (value: AccessChoice) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor="partner-access">Доступ партнера до магазину</Label>
      <Select value={value} onValueChange={(v) => onChange(v as AccessChoice)} disabled={disabled}>
        <SelectTrigger id="partner-access">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">Без доступу</SelectItem>
          <SelectItem value="member">Робота з даними</SelectItem>
          <SelectItem value="admin">Керування</SelectItem>
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{HINTS[value]}</p>
    </div>
  );
}
