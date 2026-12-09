# Comparison with 12 chat projects

This review uses public project documentation and source code. It compares behavior and architecture for a guest-room chat demo.

| Project | What it does | Relay Chat decision |
| --- | --- | --- |
| [Socket.IO chat example](https://socket.io/docs/v4/tutorial/step-8) | Confirms sends and deduplicates retried messages using client-generated identifiers. | Keep the draft until the server confirms storage. Retry the same message ID after an uncertain send. |
| [Django Channels tutorial](https://channels.readthedocs.io/en/stable/tutorial/part_2.html) | Broadcasts WebSocket messages to named groups using a Redis channel layer. | Keep scoped room broadcasts. Redis serves as the roster store in this single-process implementation. |
| [Gorilla WebSocket chat example](https://github.com/gorilla/websocket/blob/main/examples/chat/README.md) | Disconnects a client with a full send buffer and preserves scroll position while reading the log. | Bound each socket’s outbound buffer and keep readers at their place in the timeline. |
| [dwyl Phoenix Chat](https://github.com/dwyl/phoenix-chat-example/blob/main/presence.md) | Sends a presence snapshot and accounts for separate connections with the same name. | Use a connection UUID for each guest and test that one same-name guest leaving preserves the other. |
| [Mattermost](https://docs.mattermost.com/end-user-guide/preferences/set-your-status-availability) | Distinguishes online, away, do-not-disturb and offline availability. | Label the guest roster by connection status. Presence answers who is connected to this room. |
| [Rocket.Chat](https://docs.rocket.chat/docs/channels) | Organizes team conversations into public and private channels with different membership rules. | Use named rooms for distinct topics and identify them as shared guest spaces in the join screen. |
| [Zulip](https://web.zulip.com/api/set-typing-status) | Uses typing start and stop events with an expiration fallback. | Scope typing to the room and verify that an abandoned typing indicator disappears on its own. |
| [Element Web](https://docs.element.io/latest/element-support/matrix-rooms/managing-a-room-room-settings/) | Allows room administrators to set which members can see historical messages. | Say what joining exposes. Any guest who enters a room can see its latest 50 messages. |
| [Tinode](https://github.com/tinode/chat#features) | Distinguishes server acceptance, recipient delivery, read status and typing. | Confirm that the server accepted a send. The confirmation makes no claim about readership. |
| [Chatwoot](https://chatwoot.help/hc/user-guide/articles/1677691027-how-to-setup-a-web_socket-connection) | Sends distinct message and typing events within the applicable support conversation. | Keep typing as transient events. Store only messages in PostgreSQL. |
| [Converse.js](https://cdn.conversejs.org/) | Combines group rooms, guest entry, chat status and message archives in a browser client. | Offer a no-account browser demo with room history backed by PostgreSQL in persistent mode. |
| [The Lounge](https://github.com/thelounge/thelounge#overview) | Keeps its IRC connections alive and resumes the web client experience across devices. | Rejoin the current room and reload recent history on reconnect. The guest connection belongs to the current browser tab. |

The closest technical references are the Socket.IO example for send reliability and dwyl’s Phoenix Chat example for guest presence. Relay Chat uses a native WebSocket protocol, PostgreSQL history and Redis presence leases. The project is useful for a study group, game lobby, event discussion room or as a starting point for an embedded chat feature. Team messaging with private conversations calls for authenticated membership and moderation.
