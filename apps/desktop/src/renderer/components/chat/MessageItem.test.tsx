// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@rp/shared';
import { MessageItem } from './MessageItem';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const message: ChatMessage = { id: 'm1', sessionId: 's1', role: 'assistant', content: 'Hi ah!', createdAt: '2026-12-21T12:00:00.000Z' };

function setValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('editing a chat message', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('offers Edit only when given onEdit, and saves the new text', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MessageItem message={message} characterName="Maddy" userName="You" streaming={false} />));
    expect(host.querySelector('button[aria-label="Edit message"]')).toBeNull();

    const saved: Array<[string, string]> = [];
    const onEdit = async (id: string, text: string) => (saved.push([id, text]), true);
    await act(async () => root.render(<MessageItem message={message} characterName="Maddy" userName="You" streaming={false} onEdit={onEdit} />));
    await act(async () => (host.querySelector('button[aria-label="Edit message"]') as HTMLButtonElement).click());
    const box = host.querySelector('textarea') as HTMLTextAreaElement;
    expect(box.value).toBe('Hi ah!');
    const save = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Save') as HTMLButtonElement;
    expect(save().disabled).toBe(true); // unchanged text
    await act(async () => setValue(box, 'Hi Sam!'));
    await act(async () => save().click());
    expect(saved).toEqual([['m1', 'Hi Sam!']]);
    expect(host.querySelector('textarea')).toBeNull(); // closed after saving

    // Not while the message is still streaming.
    await act(async () => root.render(<MessageItem message={message} characterName="Maddy" userName="You" streaming onEdit={onEdit} />));
    expect(host.querySelector('button[aria-label="Edit message"]')).toBeNull();
    act(() => root.unmount());
  });
});
