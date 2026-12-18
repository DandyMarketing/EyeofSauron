/**
 * The brief's tasks, editable (Khai, 18 Dec 2026: "allow people after the
 * brief is created to adjust the brief such as change assigned etc").
 *
 * One module for both places a task list is shown in Plan:
 *   - the DRAFT, before "Create this event": a change edits the draft in the
 *     page, and Create saves it as changed;
 *   - a SAVED event, after Create or reopened later: each change is saved at
 *     once (PATCH /api/events/:id/tasks), and the next Send to Monday offers it
 *     as a tick on the item already on the board.
 *
 * Three things change -- wording, who, when (Khai's choice). WHO is chosen from
 * Monday's own people (/api/monday/people), so the send never meets a name it
 * cannot match: a name typed that is not on the list is refused and put back.
 * If Monday's list cannot be read, any name is accepted and the page says so,
 * rather than leaving nobody able to assign anything.
 */

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DAY = 86400000;

/** The planner's "days before" as a date: the server's taskDue(), mirrored. */
export function dueFromTMinus(start, end, tMinus) {
  const s = Date.parse(start + 'T00:00:00Z');
  if (Number.isNaN(s) || !Number.isFinite(Number(tMinus))) return '';
  const t = Number(tMinus);
  if (t >= 0) return new Date(s - t * DAY).toISOString().slice(0, 10);
  const e = Date.parse((end || start) + 'T00:00:00Z');
  return new Date((Number.isNaN(e) ? s : e) - t * DAY).toISOString().slice(0, 10);
}

let peoplePromise = null;
/** Monday's people, fetched once per page. */
export function loadPeople(token) {
  if (!peoplePromise) {
    peoplePromise = fetch('/api/monday/people', { headers: { Authorization: 'Bearer ' + token } })
      .then(r => r.json()).then(j => j.people || []).catch(() => []);
  }
  return peoplePromise;
}

function injectStyles() {
  if (document.getElementById('task-edit-css')) return;
  const style = document.createElement('style');
  style.id = 'task-edit-css';
  style.textContent = `
    .te-list { display: flex; flex-direction: column; gap: 8px; margin: 8px 0; }
    .te-row { border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; background: var(--surface); }
    .te-top { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .te-row input, .te-row textarea { font: inherit; font-size: 14px; color: var(--text); background: var(--bg);
      border: 1px solid var(--border); border-radius: 8px; padding: 5px 8px; box-sizing: border-box; min-width: 0; }
    .te-date { width: 9.5em; }
    .te-owner { flex: 1 1 10em; }
    .te-what { width: 100%; margin-top: 6px; resize: vertical; min-height: 2.4em; line-height: 1.4; }
    .te-meta { color: var(--text-muted); font-size: 13px; }
    .te-msg { font-size: 13px; margin-top: 4px; min-height: 0; }
    .te-msg.ok { color: var(--text-muted); }
    .te-msg.err { color: var(--error); }
    .te-note { color: var(--text-muted); font-size: 13px; }
    .te-row input:invalid { border-color: var(--error); }
  `;
  document.head.appendChild(style);
}

/**
 * @param {{
 *   container: Element, tasks: Array<object>, start: string, end: string, token: string,
 *   save?: (task: object, change: object) => Promise<string|null>,
 * }} opts
 *   save: for a SAVED event, persists one change and answers an error message
 *   or null. Absent for the draft, where the change only edits `tasks` in place.
 */
export async function renderTaskEditor(opts) {
  injectStyles();
  const people = await loadPeople(opts.token);
  const known = new Map(people.map(n => [n.toLowerCase(), n]));
  const listId = 'te-people-' + Math.random().toString(36).slice(2, 8);
  const dateOf = t => t.due_date || dueFromTMinus(opts.start, opts.end, t.t_minus_days);

  opts.container.innerHTML =
    (people.length ? '' : '<div class="te-note">Could not read Monday\'s people just now, so any name can be typed. Send to Monday will ask about a name it cannot match.</div>') +
    '<datalist id="' + listId + '">' + people.map(n => '<option value="' + esc(n) + '">').join('') + '</datalist>' +
    '<div class="te-list">' + opts.tasks.map((t, i) =>
      '<div class="te-row" data-i="' + i + '">' +
        '<div class="te-top">' +
          '<input type="date" class="te-date" aria-label="Due date" value="' + esc(dateOf(t)) + '">' +
          '<input type="text" class="te-owner" aria-label="Assigned to" list="' + listId + '" placeholder="Who" autocomplete="off" value="' + esc(t.owner_name || '') + '">' +
          (t.channel ? '<span class="te-meta">' + esc(t.channel) + '</span>' : '') +
        '</div>' +
        '<textarea class="te-what" rows="2" aria-label="Task">' + esc(t.description || '') + '</textarea>' +
        '<div class="te-msg"></div>' +
      '</div>').join('') + '</div>';

  opts.container.querySelectorAll('.te-row').forEach(row => {
    const t = opts.tasks[Number(row.dataset.i)];
    const msg = row.querySelector('.te-msg');
    const say = (text, bad) => { msg.textContent = text; msg.className = 'te-msg ' + (bad ? 'err' : 'ok'); };
    const commit = async (change, revert) => {
      if (!opts.save) { Object.assign(t, change); say('Changed', false); return; }
      say('Saving…', false);
      const err = await opts.save(t, change);
      if (err) { revert(); say(err, true); } else { Object.assign(t, change); say('Saved', false); }
    };

    const date = row.querySelector('.te-date');
    date.addEventListener('change', () => {
      const before = dateOf(t);
      if (!date.value) { date.value = before; say('A task needs a date.', true); return; }
      commit({ due_date: date.value }, () => { date.value = before; });
    });

    const owner = row.querySelector('.te-owner');
    owner.addEventListener('change', () => {
      const before = t.owner_name || '';
      const typed = owner.value.trim();
      if (typed === before) return;
      // Monday's exact spelling, or nothing. Free text only when the list could not be read.
      const name = !typed ? '' : people.length ? known.get(typed.toLowerCase()) : typed;
      if (name === undefined) { owner.value = before; say('"' + typed + '" is not on Monday. Pick a name from the list.', true); return; }
      owner.value = name;
      commit({ owner_name: name || null }, () => { owner.value = before; });
    });

    const what = row.querySelector('.te-what');
    what.addEventListener('change', () => {
      const before = t.description || '';
      const text = what.value.trim();
      if (text === before) return;
      if (!text) { what.value = before; say('A task needs some words.', true); return; }
      commit({ description: text }, () => { what.value = before; });
    });
  });
}
