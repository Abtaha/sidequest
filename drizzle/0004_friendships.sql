CREATE TABLE "sq_friendships" (
	"first_id" text NOT NULL,
	"second_id" text NOT NULL,
	"requested_by" text NOT NULL,
	"accepted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sq_friendships_first_id_second_id_pk" PRIMARY KEY("first_id","second_id"),
	CONSTRAINT "sq_friendships_pair" CHECK ("sq_friendships"."first_id" COLLATE "C" < "sq_friendships"."second_id" COLLATE "C" and "sq_friendships"."requested_by" in ("sq_friendships"."first_id", "sq_friendships"."second_id"))
);
--> statement-breakpoint
ALTER TABLE "sq_friendships" ADD CONSTRAINT "sq_friendships_first_id_user_id_fk" FOREIGN KEY ("first_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sq_friendships" ADD CONSTRAINT "sq_friendships_second_id_user_id_fk" FOREIGN KEY ("second_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sq_friendships_second" ON "sq_friendships" USING btree ("second_id");