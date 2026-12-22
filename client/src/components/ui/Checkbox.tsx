import React from 'react';

interface CheckboxProps {
  id: string;
  value: boolean;
  onChange: () => void;
  children: React.ReactNode;
  className?: string;
}

export function Checkbox({
  id,
  value,
  onChange,
  children,
  className = '',
}: CheckboxProps) {
  return (
    <label
      htmlFor={id}
      className={`inline-flex items-center gap-2 cursor-pointer text-sm ${className}`}
    >
      <input
        type="checkbox"
        id={id}
        checked={value}
        onChange={onChange}
        className="h-4 w-4 rounded-lg border-sky-200 text-sky-1000 focus:ring-sky-700"
      />
      <span>{children}</span>
    </label>
  );
}

export default Checkbox;
