// shadcn/ui new-york-v4 registry, adapted to the login-only Tailwind prefix.
// https://ui.shadcn.com/r/styles/new-york-v4/{button,input,label,card}.json
import type { ComponentProps } from 'react';
import * as LabelPrimitive from '@radix-ui/react-label';
import { cva, type VariantProps } from 'class-variance-authority';
import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

const merge = extendTailwindMerge({ prefix: 'login' });

function cn(...inputs: ClassValue[]) {
  return merge(clsx(inputs));
}

const buttonVariants = cva(
  'login:inline-flex login:shrink-0 login:items-center login:justify-center login:gap-2 login:rounded-md login:text-sm login:font-medium login:whitespace-nowrap login:disabled:pointer-events-none login:disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'login:bg-primary login:text-primary-foreground login:hover:bg-primary/90',
        outline: 'login:border login:bg-background login:hover:bg-accent login:hover:text-accent-foreground',
        ghost: 'login:hover:bg-accent login:hover:text-accent-foreground',
      },
      size: {
        default: 'login:h-9 login:px-4 login:py-2',
        icon: 'login:size-9',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export function Button({
  className, variant = 'default', size = 'default', ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return (
    <button
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export function Input({ className, type, ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'login:h-9 login:w-full login:min-w-0 login:rounded-md login:border login:border-input login:bg-transparent login:px-3 login:py-1 login:text-base login:placeholder:text-muted-foreground login:disabled:opacity-50 login:aria-invalid:border-destructive',
        className,
      )}
      {...props}
    />
  );
}

export function Label({ className, ...props }: ComponentProps<typeof LabelPrimitive.Root>) {
  return (
    <LabelPrimitive.Root
      data-slot="label"
      className={cn('login:flex login:items-center login:gap-2 login:text-sm login:leading-none login:font-medium login:select-none', className)}
      {...props}
    />
  );
}

export function Card({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="card"
      className={cn('login:flex login:flex-col login:gap-6 login:rounded-xl login:border login:bg-card login:py-6 login:text-card-foreground', className)}
      {...props}
    />
  );
}
