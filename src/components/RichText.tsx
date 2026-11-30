import { Fragment, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { parseRichText, RichInline } from '@/lib/richText';

function renderInline(nodes: RichInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.value}</Fragment>;
      case 'code':
        return (
          <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] text-foreground">
            {node.value}
          </code>
        );
      case 'strong':
        return <strong key={key} className="font-semibold text-foreground">{renderInline(node.children, key)}</strong>;
      case 'em':
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-2 break-all hover:text-primary/80"
          >
            {renderInline(node.children, key)}
          </a>
        );
    }
  });
}

interface RichTextProps {
  text: string;
  className?: string;
}

/**
 * Renders a feedback description or comment: line breaks, clickable links and
 * basic Markdown. Built from React elements only (no raw HTML), see
 * src/lib/richText.ts for the supported syntax.
 */
export function RichText({ text, className }: RichTextProps) {
  const blocks = parseRichText(text);

  return (
    <div className={cn('space-y-2 break-words', className)}>
      {blocks.map((block, index) => {
        const key = `b${index}`;
        switch (block.type) {
          case 'paragraph':
            return (
              <p key={key}>
                {block.lines.map((line, lineIndex) => (
                  <Fragment key={`${key}-l${lineIndex}`}>
                    {lineIndex > 0 && <br />}
                    {renderInline(line, `${key}-l${lineIndex}`)}
                  </Fragment>
                ))}
              </p>
            );
          case 'heading':
            return (
              <p key={key} className="font-semibold text-foreground">
                {renderInline(block.children, key)}
              </p>
            );
          case 'list': {
            const items = block.items.map((item, itemIndex) => (
              <li key={`${key}-i${itemIndex}`}>{renderInline(item, `${key}-i${itemIndex}`)}</li>
            ));
            return block.ordered ? (
              <ol key={key} start={block.start} className="list-decimal space-y-1 pl-6">
                {items}
              </ol>
            ) : (
              <ul key={key} className="list-disc space-y-1 pl-6">
                {items}
              </ul>
            );
          }
          case 'code':
            return (
              <pre key={key} className="overflow-x-auto rounded bg-muted p-3 font-mono text-sm text-foreground">
                <code>{block.value}</code>
              </pre>
            );
        }
      })}
    </div>
  );
}
