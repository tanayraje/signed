-- Tell the sender when their letter is opened.
alter table public.letters add column if not exists told_read boolean not null default false;
update public.letters set told_read = true where opened_at is not null;
create index if not exists letters_read_untold on public.letters (opened_at) where told_read = false and opened_at is not null;
