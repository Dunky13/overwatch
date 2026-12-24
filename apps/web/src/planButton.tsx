import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";
import { errorMessage } from "./api.ts";
import { useCreatePlan } from "./queries.ts";
import { useToast } from "./toast.tsx";

/** Plans an action whose input is already known and opens the plan for review. Nothing runs before the confirm there. */
export function PlanButton({
  actionId,
  input,
  label,
  className = "btn",
  disabled = false,
  children,
}: {
  actionId: string;
  input: unknown;
  label?: string;
  className?: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const create = useCreatePlan();
  const navigate = useNavigate();
  const toast = useToast();
  const { pathname, hash } = useLocation();
  return (
    <button
      type="button"
      className={className}
      disabled={disabled || create.isPending}
      aria-label={label}
      onClick={() =>
        create.mutate(
          { actionId, input },
          {
            onSuccess: (p) => void navigate(`/actions?plan=${p.id}`, { state: { from: pathname + hash } }),
            onError: (e) => toast(errorMessage(e), "bad"),
          },
        )
      }
    >
      {children}
    </button>
  );
}
