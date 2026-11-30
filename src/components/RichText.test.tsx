import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { RichText } from './RichText';

describe('RichText', () => {
  it('renders bare URLs and markdown links as new-tab links', () => {
    render(<RichText text={'Help: https://docs.getintake.de/hilfe/sync and [FAQ](https://getintake.de/faq).'} />);

    const bare = screen.getByRole('link', { name: 'https://docs.getintake.de/hilfe/sync' });
    expect(bare).toHaveAttribute('href', 'https://docs.getintake.de/hilfe/sync');
    expect(bare).toHaveAttribute('target', '_blank');
    expect(bare).toHaveAttribute('rel', 'noopener noreferrer');

    const named = screen.getByRole('link', { name: 'FAQ' });
    expect(named).toHaveAttribute('href', 'https://getintake.de/faq');
    expect(named).toHaveAttribute('target', '_blank');
  });

  it('renders line breaks, bold, italic, code and lists', () => {
    const { container } = render(<RichText text={'First line\nSecond **bold** *it* `code`\n\n- a\n- b\n\n1. x\n2. y'} />);

    expect(container.querySelector('p br')).not.toBeNull();
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(container.querySelector('em')?.textContent).toBe('it');
    expect(container.querySelector('code')?.textContent).toBe('code');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(2);
  });

  it('never renders HTML from the text', () => {
    const payload = '<script>alert(1)</script><img src=x onerror="alert(1)"><a href="javascript:alert(1)">x</a>';
    const { container } = render(<RichText text={payload} />);

    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
  });

  it('does not link javascript:, data: or other unsafe URLs', () => {
    const { container } = render(
      <RichText text={'[a](javascript:alert) [b](data:text/html,hi) [c](JAVASCRIPT:alert) javascript:alert(1) [d](//evil.example)'} />
    );

    expect(container.querySelectorAll('a')).toHaveLength(0);
    expect(container.textContent).toContain('a b c');
  });

  it('links mailto addresses', () => {
    render(<RichText text={'[Mail us](mailto:support@example.com)'} />);
    expect(screen.getByRole('link', { name: 'Mail us' })).toHaveAttribute('href', 'mailto:support@example.com');
  });
});
