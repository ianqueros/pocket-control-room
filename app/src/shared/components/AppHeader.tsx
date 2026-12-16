import { NavLink } from "react-router-dom";
import { agentsRoute } from "../../core/agents-routes";
import { cn } from "../lib/utils";
import { Icon } from "./Icon";
import { buttonVariants } from "./ui/button";

const navItem = "flex-1 max-sm:flex-col max-sm:gap-0.5 max-sm:py-1 max-sm:text-xs";
const navLink = cn(
  buttonVariants({ variant: "ghost" }),
  navItem,
  "aria-[current=page]:bg-muted aria-[current=page]:text-primary",
);

export function AppHeader() {
  return (
    <header className="site-header bg-card">
      <div className="page-width flex min-h-16 items-center gap-4 py-2">
        <span className="site-brand mr-auto hidden items-center gap-2 font-semibold text-primary sm:flex">
          <img src="/icons/pocket.svg" alt="" width={32} height={32} className="rounded-md" />
          Pocket
        </span>
        <nav aria-label="Main" className="flex w-full gap-2 sm:w-auto">
          <NavLink to="/" end className={navLink}>
            <Icon name="home" className="text-xl" /> Home
          </NavLink>
          <NavLink to="/tasks" className={navLink}>
            <Icon name="tasks" className="text-xl" /> Tasks
          </NavLink>
          <NavLink to={agentsRoute} className={navLink}>
            <Icon name="apps" className="text-xl" /> Agents
          </NavLink>
        </nav>
      </div>
    </header>
  );
}
