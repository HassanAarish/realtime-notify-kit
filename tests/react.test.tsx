// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { NotificationClient } from "../src/client/index.js";
import { useNotifications, useOnNotification } from "../src/react/index.js";
import { flush, makeClient, notifications } from "./fake-socket.js";

afterEach(cleanup);

function Bell({ client, onNew }: { client: NotificationClient; onNew?: (type: string) => void }) {
  const { notifications: list, unreadCount, status, markAllRead } = useNotifications(client);
  useOnNotification(client, (n) => onNew?.(n.type));
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="count">{unreadCount}</span>
      <ul>
        {list.map((n) => (
          <li key={n.id}>{n.type}</li>
        ))}
      </ul>
      <button onClick={() => void markAllRead()}>Mark all read</button>
    </div>
  );
}

describe("useNotifications", () => {
  test("renders the state and re-renders on new notifications", async () => {
    const { client, socket } = makeClient();
    render(<Bell client={client} />);
    await act(flush);
    expect(screen.getByTestId("status").textContent).toBe("connected");
    expect(screen.getByTestId("count").textContent).toBe("0");

    act(() => socket.serverEmit("notification", { notification: notifications(1)[0], unreadCount: 1 }));
    expect(screen.getByTestId("count").textContent).toBe("1");
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["n0"]);
  });

  test("its actions work", async () => {
    const { client, socket } = makeClient();
    render(<Bell client={client} />);
    await act(flush);
    act(() => socket.serverEmit("notification", { notification: notifications(1)[0], unreadCount: 1 }));
    await act(async () => fireEvent.click(screen.getByText("Mark all read")));
    expect(screen.getByTestId("count").textContent).toBe("0");
    expect(socket.sent.at(-1)?.event).toBe("notifications:mark-read");
  });
});

describe("useOnNotification", () => {
  test("calls the latest handler for each new notification, and stops on unmount", async () => {
    const { client, socket } = makeClient();
    const first = vi.fn();
    const second = vi.fn();
    const { rerender, unmount } = render(<Bell client={client} onNew={first} />);
    rerender(<Bell client={client} onNew={second} />);
    act(() => socket.serverEmit("notification", { notification: notifications(1)[0], unreadCount: 1 }));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("n0");

    unmount();
    socket.serverEmit("notification", { notification: notifications(1, 5)[0], unreadCount: 2 });
    expect(second).toHaveBeenCalledTimes(1);
  });
});
