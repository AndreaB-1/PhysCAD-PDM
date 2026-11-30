CREATE TABLE "fusion_links" (
	"item_id" uuid PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"project_id" text NOT NULL,
	"lineage_id" text NOT NULL,
	"name" text NOT NULL,
	"project_name" text DEFAULT '' NOT NULL,
	"folder_path" text DEFAULT '' NOT NULL,
	"web_url" text,
	"last_version" integer NOT NULL,
	"versions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fusion_links_lineage_id_unique" UNIQUE("lineage_id")
);
--> statement-breakpoint
ALTER TABLE "lifecycle_states" ADD COLUMN "is_import" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "fusion_links" ADD CONSTRAINT "fusion_links_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Every existing vault gets a "Fusion 360" state for imported designs (frozen; can go on to Released or Obsolete).
INSERT INTO "lifecycle_states" ("vault_id", "name", "color", "sort", "freezes", "is_release", "is_initial", "allowed_roles", "transitions_to", "is_import")
SELECT v.id,
       CASE WHEN EXISTS (SELECT 1 FROM "lifecycle_states" x WHERE x.vault_id = v.id AND lower(x.name) = 'fusion 360') THEN 'Fusion 360 import' ELSE 'Fusion 360' END,
       '#14b8a6',
       COALESCE((SELECT max(s.sort) + 1 FROM "lifecycle_states" s WHERE s.vault_id = v.id), 0),
       true, false, false, '["admin","editor"]'::jsonb,
       COALESCE((SELECT jsonb_agg(s.id::text ORDER BY s.sort) FROM "lifecycle_states" s
                 WHERE s.vault_id = v.id AND s.archived = false AND s.name IN ('Released', 'Obsolete')), '[]'::jsonb),
       true
FROM "vaults" v
WHERE NOT EXISTS (SELECT 1 FROM "lifecycle_states" s WHERE s.vault_id = v.id AND s.is_import);
