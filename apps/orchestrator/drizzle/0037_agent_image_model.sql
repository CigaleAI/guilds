-- Every agent config holds `image_model`, the model `image_generate` makes images with; a config
-- that predates it holds none, so its agent makes no images.
UPDATE public.agents
   SET config = jsonb_build_object('image_model', NULL) || config
 WHERE NOT config ? 'image_model';
