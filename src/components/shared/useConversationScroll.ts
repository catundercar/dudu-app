import { useCallback, useRef, useState } from 'react';

function distanceToBottom(el: HTMLElement) {
  return el.scrollHeight - el.clientHeight - el.scrollTop;
}

export function useConversationScroll() {
  const scrollRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);
  const [isScrolledAway, setIsScrolledAway] = useState(false);
  const [unseenNewCount, setUnseenNewCount] = useState(0);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
    following.current = true;
    setIsScrolledAway(false);
    setUnseenNewCount(0);
  }, []);

  const followIfPinned = useCallback(() => {
    if (following.current) scrollToBottom();
  }, [scrollToBottom]);

  const handleContentChange = useCallback((addedMessages = 0, userJustSent = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (following.current || userJustSent || distanceToBottom(el) <= 64) {
      scrollToBottom();
    } else if (addedMessages > 0) {
      setUnseenNewCount(count => count + addedMessages);
    }
  }, [scrollToBottom]);

  const recordScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return 0;
    const delta = el.scrollTop - lastTop.current;
    lastTop.current = el.scrollTop;
    const distance = distanceToBottom(el);
    if (distance <= 64) {
      if (!following.current) scrollToBottom();
    } else if (delta < 0) {
      // Content growth alone cannot detach a reader who was following the tail.
      following.current = false;
    }
    setIsScrolledAway(!following.current && distance > 180);
    return delta;
  }, [scrollToBottom]);

  return { scrollRef, scrollToBottom, followIfPinned, handleContentChange, recordScroll, isScrolledAway, unseenNewCount };
}
