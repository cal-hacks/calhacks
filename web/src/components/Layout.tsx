import { useEffect } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { useDB } from "../lib/db";
import { currentUser } from "../lib/api";
import { connectAs, syncGoals, useLive } from "../lib/live";
import { APP_NAME } from "../lib/meta";
import { startPush } from "../lib/push";
import { Avatar } from "./Avatar";
import { InvitePrompt } from "./Invites";
import { PushPrompt, useNotificationTaps } from "./Notifications";
import { BeeLogo } from "./ui";
import { ChartIcon, ChatIcon, PeopleIcon, PersonIcon, ShareIcon, TargetIcon } from "./icons";

const NAV = [
  { to: "/group", label: "Chats", icon: ChatIcon },
  { to: "/share", label: "Share", icon: ShareIcon },
  { to: "/", label: "Dashboard", icon: ChartIcon, end: true },
  { to: "/goals", label: "Goals", icon: TargetIcon },
  { to: "/friends", label: "Friends", icon: PeopleIcon },
  { to: "/settings", label: "Profile", icon: PersonIcon },
];

export function Layout() {
  const db = useDB();
  const me = currentUser(db);
  const pending = me ? db.connections.filter((c) => c.toId === me.id && c.status === "pending").length : 0;
  const live = useLive();
  useNotificationTaps();

  // Connect as this account, then push goals friends should see.
  useEffect(() => {
    if (me) connectAs(me);
  }, [me?.id]);
  useEffect(() => {
    if (!me || live.status !== "ready") return;
    syncGoals(me.id, db.goals, db.logs);
    void startPush(me.id);
    // Once per connection; later changes are pushed by api.ts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.status, me?.id]);

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand">
          <BeeLogo size={40} /> {APP_NAME}
        </div>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end} className="nav-item">
            <span className="nav-icon" aria-hidden><n.icon size={24} /></span>
            <span className="nav-label">{n.label}</span>
            {n.to === "/friends" && pending > 0 && <span className="badge" aria-label={`${pending} requests`}>{pending}</span>}
          </NavLink>
        ))}
        {me && (
          <NavLink to="/settings" className="sidebar-me">
            <Avatar user={me} size={32} />
            <span>
              <strong>{me.displayName}</strong>
              <small>@{me.username}</small>
            </span>
          </NavLink>
        )}
      </nav>
      <main className="content">
        <InvitePrompt />
        <PushPrompt />
        <Outlet />
      </main>
    </div>
  );
}
