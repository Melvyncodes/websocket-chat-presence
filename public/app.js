const element = (id) => document.getElementById(id);
const joinForm = element('join-form');
const messageForm = element('message-form');
const sendButton = messageForm.querySelector('button');
const input = element('message');
const messages = element('messages');
const timeline = messages.parentElement;
const roomButtons = document.querySelectorAll('[data-room]');
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let room = 'general';
let name = '';
let socket;
let self;
let retry;
let failures = 0;
let typingTimer;
let lastTyping = 0;
let draft;
let confirmationTimer;
const typists = new Map();

function connectionStatus(text, online = false) {
  element('status').textContent = text;
  element('status').dataset.online = String(online);
  for (const field of messageForm.elements) field.disabled = !online;
}

function releaseSend() {
  clearTimeout(confirmationTimer);
  confirmationTimer = undefined;
  sendButton.disabled = !self;
}

function confirmSend(id) {
  if (draft?.id !== id) return;
  if (input.value.trim() === draft.text) input.value = '';
  draft = undefined;
  releaseSend();
  notice();
}

function notice(text = '') {
  element('notice').textContent = text;
  element('notice').hidden = !text;
}

function showPresence(members) {
  const ordered = [...members].sort((left, right) => left.name.localeCompare(right.name));
  element('members').replaceChildren(...ordered.map((member) => {
    const row = document.createElement('li');
    row.textContent = member.name + (member.id === self ? ' (you)' : '');
    return row;
  }));
  element('count').textContent = members.length;
  element('no-members').hidden = members.length > 0;
}

function showTyping() {
  const names = [...typists.values()];
  element('typing').textContent = names.length
    ? `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} typing…` : '';
}

function showMessage(message, senderId) {
  const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
  const row = document.createElement('li');
  row.className = 'message';
  row.dataset.self = String(Boolean(self && senderId === self));
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = Array.from(message.author)[0].toUpperCase();
  const content = document.createElement('div');
  const author = document.createElement('strong');
  author.textContent = message.author;
  const date = document.createElement('time');
  date.dateTime = message.createdAt;
  date.textContent = clock.format(new Date(message.createdAt));
  const text = document.createElement('p');
  text.textContent = message.text;
  content.append(author, date, text);
  row.append(avatar, content);
  messages.append(row);
  while (messages.children.length > 200) messages.firstElementChild.remove();
  element('empty').hidden = true;
  if (atBottom || senderId === self) timeline.scrollTop = timeline.scrollHeight;
}

function send(event) {
  if (!self || socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(event));
  return true;
}

function stopTyping() {
  clearTimeout(typingTimer);
  if (lastTyping) send({ type: 'typing', active: false });
  lastTyping = 0;
}

function disconnect() {
  stopTyping();
  clearTimeout(retry);
  const previous = socket;
  socket = undefined;
  previous?.close();
  self = undefined;
  releaseSend();
  typists.clear();
  showTyping();
  showPresence([]);
}

function connect() {
  disconnect();
  connectionStatus('Connecting…');
  const endpoint = new URL('/ws', location.href);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(endpoint);
  socket = connection;
  connection.addEventListener('open', () => {
    if (socket === connection) connection.send(JSON.stringify({ type: 'join', room, name }));
  });
  connection.addEventListener('message', ({ data }) => {
    if (socket !== connection) return;
    const event = JSON.parse(data);
    switch (event.type) {
      case 'joined':
        self = event.self.id;
        failures = 0;
        notice();
        connectionStatus('Connected', true);
        messages.replaceChildren();
        element('empty').hidden = false;
        element('empty').textContent = 'No messages yet. Start the conversation.';
        for (const message of event.history) showMessage(message);
        if (draft && event.history.some((message) => message.id === draft.id)) confirmSend(draft.id);
        if (draft) notice('Send again to retry your unconfirmed message.');
        timeline.scrollTop = timeline.scrollHeight;
        showPresence(event.members);
        for (const member of event.typing) typists.set(member.id, member.name);
        showTyping();
        break;
      case 'presence':
        showPresence(event.members);
        break;
      case 'message':
        showMessage(event.message, event.senderId);
        break;
      case 'accepted':
        confirmSend(event.id);
        break;
      case 'typing':
        if (event.member.id === self) break;
        if (event.active) typists.set(event.member.id, event.member.name);
        else typists.delete(event.member.id);
        showTyping();
        break;
      case 'error':
        if (event.id && event.id === draft?.id) releaseSend();
        notice(event.message);
        break;
    }
  });
  connection.addEventListener('close', ({ code, reason }) => {
    if (socket !== connection) return;
    disconnect();
    if (code === 1008) {
      leave();
      notice(reason || 'The server closed this connection.');
      return;
    }
    connectionStatus('Reconnecting…');
    retry = setTimeout(connect, Math.min(1000 * 2 ** failures++, 15_000));
  });
}

function leave() {
  disconnect();
  name = '';
  draft = undefined;
  failures = 0;
  messages.replaceChildren();
  input.value = '';
  notice();
  element('empty').hidden = false;
  element('empty').textContent = 'Choose a display name to join. Anyone in this room can see recent messages.';
  element('leave').hidden = true;
  messageForm.hidden = true;
  joinForm.hidden = false;
  connectionStatus('Disconnected');
  element('name').focus();
}

joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const candidate = element('name').value.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,23}$/u.test(candidate)) {
    notice('Start with a letter or number. Use up to 24 letters, numbers, spaces, dots, dashes or underscores.');
    return;
  }
  name = candidate;
  notice();
  joinForm.hidden = true;
  messageForm.hidden = false;
  element('leave').hidden = false;
  connect();
});

messageForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || confirmationTimer || !self) return;
  if (!draft || draft.text !== text) draft = { id: crypto.randomUUID(), text };
  if (!send({ type: 'message', ...draft })) return;
  sendButton.disabled = true;
  notice();
  stopTyping();
  confirmationTimer = setTimeout(() => {
    releaseSend();
    notice('Send again to retry your unconfirmed message.');
  }, 5000);
});

input.addEventListener('input', () => {
  if (!input.value.trim()) {
    stopTyping();
    return;
  }
  if (Date.now() - lastTyping >= 1500 && send({ type: 'typing', active: true })) {
    lastTyping = Date.now();
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 1800);
});
input.addEventListener('blur', stopTyping);
element('leave').addEventListener('click', leave);

for (const button of roomButtons) {
  button.addEventListener('click', () => {
    if (button.dataset.room === room) return;
    room = button.dataset.room;
    element('room').textContent = room;
    for (const option of roomButtons) option.setAttribute('aria-current', String(option === button));
    if (!name) return;
    failures = 0;
    draft = undefined;
    messages.replaceChildren();
    input.value = '';
    element('empty').hidden = true;
    notice();
    connect();
  });
}

const jump = document.createElement("button");
jump.type="button";
jump.className="jump-latest";
jump.textContent="Latest ↓";
jump.hidden=true;
timeline.style.position="relative";
jump.style.position="sticky";
jump.style.bottom="6px";
timeline.append(jump);
function checkScroll(){
 jump.hidden=timeline.scrollHeight-timeline.clientHeight-timeline.scrollTop<120;
}
timeline.addEventListener("scroll",checkScroll,{passive:true});
jump.onclick=()=>{timeline.scrollTop=timeline.scrollHeight;input.focus()};
new ResizeObserver(checkScroll).observe(messages);
