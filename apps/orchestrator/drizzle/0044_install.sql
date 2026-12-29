-- One row names this install: the containers it creates carry the id, so the orchestrators of two
-- databases on one Docker engine tell theirs apart. The first start writes it.
CREATE TABLE public.install (
	singleton boolean PRIMARY KEY DEFAULT true,
	id text NOT NULL,
	CONSTRAINT install_singleton_check CHECK (singleton)
);
