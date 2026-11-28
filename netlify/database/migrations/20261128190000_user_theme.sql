-- Each user's day / night (light / dark) screen choice, so it follows them to every PC and phone.
ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT 'light';
