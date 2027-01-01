import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { IconButton } from './IconButton';
import { Input, type InputProps } from './Input';
import { cx } from './cx';

export interface PasswordInputProps extends Omit<InputProps, 'type' | 'leadingIcon' | 'onShow'> {
  /** Runs before the text is shown, to fetch a saved password that isn't in the field yet. */
  onShow?: () => Promise<void>;
}

/**
 * Password field with a show / hide toggle on the right. The toggle is a real button (keyboard
 * reachable, "Show password" / "Hide password", aria-pressed), so it works without a mouse.
 */
export function PasswordInput({ size = 'md', className, onShow, ...rest }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  const toggle = async () => {
    if (!visible) await onShow?.();
    setVisible(!visible);
  };
  return (
    <div className="relative w-full">
      <Input
        {...rest}
        size={size}
        type={visible ? 'text' : 'password'}
        autoComplete={rest.autoComplete ?? 'off'}
        spellCheck={false}
        className={cx(size === 'sm' ? 'pr-7' : 'pr-9', className)}
      />
      <IconButton
        icon={visible ? EyeOff : Eye}
        size="sm"
        label={visible ? 'Hide password' : 'Show password'}
        pressed={visible}
        disabled={rest.disabled}
        onClick={() => void toggle()}
        className={cx(
          'absolute top-1/2 -translate-y-1/2',
          size === 'sm' ? 'right-0' : 'right-1'
        )}
      />
    </div>
  );
}
