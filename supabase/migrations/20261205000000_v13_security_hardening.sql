-- VNStation v1.3 Security Hardening Migration
-- Fixes P0/P1 audit findings:
--   1. Immutable column triggers on friendships, conversations, and profiles (blocks hijack & friend_code spoofing)
--   2. Scopes profiles_select RLS to self + friends/pending/conversation peers (blocks global directory scraping)
--   3. Adds SECURITY DEFINER RPCs: lookup_profile_by_friend_code, is_username_available
--   4. Fixes send_direct_message RLS conflict on existing threads + restores block check in are_accepted_friends
--   5. Adds DB-level rate limits (messages, abuse_reports, pending friendships) + allowFriendRequestsByCode check
--   6. Locks profile-media Storage paths strictly to <uid>/(avatar|banner).(webp|png|jpg|jpeg) & blocks bucket enumeration
--   7. Restores idx_conversations_pair_high index for pull_social_snapshot performance

-- 1. Restore missing pair_high index
CREATE INDEX IF NOT EXISTS idx_conversations_pair_high
  ON public.conversations (pair_high);

-- 2. Immutable-column & server-side rate-limit trigger functions
CREATE OR REPLACE FUNCTION public.enforce_friendships_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.requester_id IS DISTINCT FROM OLD.requester_id
     OR NEW.recipient_id IS DISTINCT FROM OLD.recipient_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Cannot modify immutable friendship participants or timestamps';
  END IF;
  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_friendships_immutability'
      AND tgrelid = 'public.friendships'::regclass
  ) THEN
    CREATE TRIGGER trg_friendships_immutability
      BEFORE UPDATE ON public.friendships
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_friendships_immutability();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_conversations_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.pair_low IS DISTINCT FROM OLD.pair_low
     OR NEW.pair_high IS DISTINCT FROM OLD.pair_high
     OR NEW.type IS DISTINCT FROM OLD.type
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Cannot modify immutable conversation participants or metadata';
  END IF;
  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_conversations_immutability'
      AND tgrelid = 'public.conversations'::regclass
  ) THEN
    CREATE TRIGGER trg_conversations_immutability
      BEFORE UPDATE ON public.conversations
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_conversations_immutability();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_profiles_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.friend_code IS NOT NULL AND NEW.friend_code IS DISTINCT FROM OLD.friend_code THEN
    RAISE EXCEPTION 'Friend code cannot be modified after creation';
  END IF;
  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Profile creation timestamp cannot be modified';
  END IF;
  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_profiles_immutability'
      AND tgrelid = 'public.profiles'::regclass
  ) THEN
    CREATE TRIGGER trg_profiles_immutability
      BEFORE UPDATE ON public.profiles
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_profiles_immutability();
  END IF;
END $$;

-- Enforce allowFriendRequestsByCode and cap outgoing pending requests per user (50)
CREATE OR REPLACE FUNCTION public.enforce_friendships_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_allow boolean;
  v_pending_count integer;
BEGIN
  SELECT COALESCE((p.privacy->>'allowFriendRequestsByCode')::boolean, true)
    INTO v_allow
  FROM public.profiles p
  WHERE p.user_id = NEW.recipient_id;

  IF v_allow IS FALSE THEN
    RAISE EXCEPTION 'This user is not accepting friend requests right now';
  END IF;

  SELECT COUNT(*)
    INTO v_pending_count
  FROM public.friendships f
  WHERE f.requester_id = NEW.requester_id
    AND f.status = 'pending';

  IF v_pending_count >= 50 THEN
    RAISE EXCEPTION 'Too many pending outgoing friend requests';
  END IF;

  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_friendships_insert_guard'
      AND tgrelid = 'public.friendships'::regclass
  ) THEN
    CREATE TRIGGER trg_friendships_insert_guard
      BEFORE INSERT ON public.friendships
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_friendships_insert_guard();
  END IF;
END $$;

-- Server-side rate limits for messages (60 / minute) and abuse_reports (10 / hour)
CREATE OR REPLACE FUNCTION public.enforce_messages_rate_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_recent integer;
BEGIN
  SELECT COUNT(*)
    INTO v_recent
  FROM public.messages m
  WHERE m.sender_id = NEW.sender_id
    AND m.created_at > now() - interval '1 minute';

  IF v_recent >= 60 THEN
    RAISE EXCEPTION 'Message rate limit exceeded — please wait a moment';
  END IF;

  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_messages_rate_limit'
      AND tgrelid = 'public.messages'::regclass
  ) THEN
    CREATE TRIGGER trg_messages_rate_limit
      BEFORE INSERT ON public.messages
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_messages_rate_limit();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.enforce_abuse_reports_rate_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_recent integer;
BEGIN
  SELECT COUNT(*)
    INTO v_recent
  FROM public.abuse_reports r
  WHERE r.reporter_id = NEW.reporter_id
    AND r.created_at > now() - interval '1 hour';

  IF v_recent >= 10 THEN
    RAISE EXCEPTION 'Report rate limit exceeded — please try again later';
  END IF;

  RETURN NEW;
END;
$function$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_abuse_reports_rate_limit'
      AND tgrelid = 'public.abuse_reports'::regclass
  ) THEN
    CREATE TRIGGER trg_abuse_reports_rate_limit
      BEFORE INSERT ON public.abuse_reports
      FOR EACH ROW
      EXECUTE FUNCTION public.enforce_abuse_reports_rate_limit();
  END IF;
END $$;

-- 3. Restore block check inside are_accepted_friends
CREATE OR REPLACE FUNCTION public.are_accepted_friends(user_a uuid, user_b uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.friendships f
    WHERE f.pair_low = LEAST(user_a, user_b)
      AND f.pair_high = GREATEST(user_a, user_b)
      AND f.status = 'accepted'
  )
  AND NOT public.is_blocked_between(user_a, user_b);
$function$;

-- 4. Make generate_unique_friend_code SECURITY DEFINER so uniqueness sees all rows
CREATE OR REPLACE FUNCTION public.generate_unique_friend_code()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  alphabet CONSTANT text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  candidate text;
  i integer;
  part1 text;
  part2 text;
BEGIN
  LOOP
    part1 := '';
    part2 := '';
    FOR i IN 1..4 LOOP
      part1 := part1 || substr(alphabet, 1 + floor(random() * length(alphabet))::integer, 1);
      part2 := part2 || substr(alphabet, 1 + floor(random() * length(alphabet))::integer, 1);
    END LOOP;
    candidate := 'VNS-' || part1 || '-' || part2;
    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE friend_code = candidate) THEN
      RETURN candidate;
    END IF;
  END LOOP;
END;
$function$;

-- 5. Restrict profiles_select to self + friends/pending/conversation peers only
ALTER POLICY profiles_select ON public.profiles
  USING (
    (SELECT auth.uid()) = user_id
    OR (
      NOT public.is_blocked_between((SELECT auth.uid()), user_id)
      AND (
        EXISTS (
          SELECT 1
          FROM public.friendships f
          WHERE f.pair_low = LEAST((SELECT auth.uid()), public.profiles.user_id)
            AND f.pair_high = GREATEST((SELECT auth.uid()), public.profiles.user_id)
        )
        OR EXISTS (
          SELECT 1
          FROM public.conversations c
          WHERE c.pair_low = LEAST((SELECT auth.uid()), public.profiles.user_id)
            AND c.pair_high = GREATEST((SELECT auth.uid()), public.profiles.user_id)
        )
      )
    )
  );

-- 6. Scoped Friend Code lookup RPC (replaces global profiles table scanning)
CREATE OR REPLACE FUNCTION public.lookup_profile_by_friend_code(p_code text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid := (SELECT auth.uid());
  v_code text := upper(btrim(COALESCE(p_code, '')));
  v_row public.profiles%ROWTYPE;
  v_allow boolean;
  v_vis text;
  v_is_friend boolean;
BEGIN
  IF v_caller IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF v_code !~ '^VNS-[A-Z0-9]{4}-[A-Z0-9]{4}$' THEN
    RETURN NULL;
  END IF;

  SELECT *
    INTO v_row
  FROM public.profiles
  WHERE friend_code = v_code
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.user_id <> v_caller THEN
    IF public.is_blocked_between(v_caller, v_row.user_id) THEN
      RETURN NULL;
    END IF;

    v_allow := COALESCE((v_row.privacy->>'allowFriendRequestsByCode')::boolean, true);
    IF NOT v_allow THEN
      RETURN NULL;
    END IF;
  END IF;

  v_is_friend := v_row.user_id = v_caller OR public.are_accepted_friends(v_caller, v_row.user_id);
  v_vis := COALESCE(v_row.privacy->>'profileVisibility', 'friends');

  RETURN jsonb_build_object(
    'user_id', v_row.user_id,
    'username', v_row.username,
    'display_name', v_row.display_name,
    'avatar_url', v_row.avatar_url,
    'avatar_preset', v_row.avatar_preset,
    'friend_code', v_row.friend_code,
    'bio', CASE WHEN v_is_friend OR v_vis = 'public' THEN v_row.bio ELSE '' END,
    'presence', CASE WHEN v_is_friend OR v_vis = 'public' THEN v_row.presence ELSE 'offline' END,
    'currently_playing', CASE WHEN v_is_friend THEN v_row.currently_playing ELSE NULL END,
    'privacy', v_row.privacy,
    'customization', CASE WHEN v_is_friend OR v_vis = 'public' THEN v_row.customization ELSE '{}'::jsonb END,
    'created_at', v_row.created_at,
    'updated_at', v_row.updated_at
  );
END;
$function$;

-- 7. Username availability check RPC (replaces broken anon REST query during registration)
CREATE OR REPLACE FUNCTION public.is_username_available(p_username text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_clean text := lower(btrim(COALESCE(p_username, '')));
BEGIN
  IF char_length(v_clean) < 3 OR char_length(v_clean) > 24 OR v_clean !~ '^[a-z0-9_]+$' THEN
    RETURN false;
  END IF;

  RETURN NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE lower(username) = v_clean
  );
END;
$function$;

-- 8. Fix send_direct_message RLS conflict on existing threads (SECURITY DEFINER with strict caller checks)
CREATE OR REPLACE FUNCTION public.send_direct_message(
  p_conversation_id uuid,
  p_sender_id uuid,
  p_recipient_id uuid,
  p_message_id uuid,
  p_client_message_id text,
  p_body text,
  p_created_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid := (SELECT auth.uid());
  v_low uuid;
  v_high uuid;
  v_conv_id uuid;
  v_ts timestamptz := now();
  v_client_id text;
  v_msg public.messages%ROWTYPE;
BEGIN
  IF p_sender_id IS NULL OR p_recipient_id IS NULL OR p_sender_id = p_recipient_id THEN
    RAISE EXCEPTION 'Invalid message participants';
  END IF;

  IF v_caller IS NULL OR v_caller <> p_sender_id THEN
    RAISE EXCEPTION 'Authentication required to send direct messages';
  END IF;

  IF char_length(btrim(COALESCE(p_body, ''))) < 1 OR char_length(btrim(p_body)) > 2000 THEN
    RAISE EXCEPTION 'Message body must be between 1 and 2000 characters';
  END IF;

  IF public.is_blocked_between(p_sender_id, p_recipient_id) THEN
    RAISE EXCEPTION 'Messaging is blocked between these accounts';
  END IF;

  IF NOT public.are_accepted_friends(p_sender_id, p_recipient_id) THEN
    RAISE EXCEPTION 'You can only message accepted friends';
  END IF;

  v_low := LEAST(p_sender_id, p_recipient_id);
  v_high := GREATEST(p_sender_id, p_recipient_id);
  v_client_id := COALESCE(NULLIF(btrim(p_client_message_id), ''), gen_random_uuid()::text);

  INSERT INTO public.conversations (id, type, pair_low, pair_high, created_at, updated_at)
  VALUES (COALESCE(p_conversation_id, gen_random_uuid()), 'direct', v_low, v_high, v_ts, v_ts)
  ON CONFLICT (pair_low, pair_high) DO UPDATE SET
    updated_at = GREATEST(public.conversations.updated_at, EXCLUDED.updated_at)
  RETURNING id INTO v_conv_id;

  INSERT INTO public.conversation_participants (conversation_id, user_id, last_read_at, muted, hidden)
  VALUES
    (v_conv_id, p_sender_id, v_ts, false, false),
    (v_conv_id, p_recipient_id, NULL, false, false)
  ON CONFLICT (conversation_id, user_id) DO UPDATE SET
    hidden = false,
    last_read_at = CASE
      WHEN public.conversation_participants.user_id = p_sender_id
        THEN GREATEST(COALESCE(public.conversation_participants.last_read_at, v_ts), v_ts)
      ELSE public.conversation_participants.last_read_at
    END;

  INSERT INTO public.messages (id, conversation_id, sender_id, client_message_id, body, created_at)
  VALUES (
    COALESCE(p_message_id, gen_random_uuid()),
    v_conv_id,
    p_sender_id,
    v_client_id,
    p_body,
    v_ts
  )
  ON CONFLICT (conversation_id, sender_id, client_message_id) DO NOTHING
  RETURNING * INTO v_msg;

  IF v_msg.id IS NULL THEN
    SELECT *
      INTO v_msg
    FROM public.messages
    WHERE conversation_id = v_conv_id
      AND sender_id = p_sender_id
      AND client_message_id = v_client_id
    LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'conversation_id', v_conv_id,
    'message', to_jsonb(v_msg)
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.lookup_profile_by_friend_code(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_profile_by_friend_code(text) TO authenticated;

REVOKE EXECUTE ON FUNCTION public.is_username_available(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_username_available(text) TO anon, authenticated;

-- 9. Lock profile-media Storage bucket paths to exact <uid>/(avatar|banner).(webp|png|jpg|jpeg)
--    and prevent public directory enumeration (public CDN downloads still work via bucket.public = true).
ALTER POLICY profile_media_public_read ON storage.objects
  TO authenticated
  USING (
    bucket_id = 'profile-media'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

ALTER POLICY profile_media_auth_insert ON storage.objects
  WITH CHECK (
    bucket_id = 'profile-media'
    AND name ~ ('^' || (SELECT auth.uid())::text || '/(avatar|banner)\.(webp|png|jpe?g)$')
  );

ALTER POLICY profile_media_auth_update ON storage.objects
  USING (
    bucket_id = 'profile-media'
    AND name ~ ('^' || (SELECT auth.uid())::text || '/(avatar|banner)\.(webp|png|jpe?g)$')
  )
  WITH CHECK (
    bucket_id = 'profile-media'
    AND name ~ ('^' || (SELECT auth.uid())::text || '/(avatar|banner)\.(webp|png|jpe?g)$')
  );

ALTER POLICY profile_media_auth_delete ON storage.objects
  USING (
    bucket_id = 'profile-media'
    AND name ~ ('^' || (SELECT auth.uid())::text || '/(avatar|banner)\.(webp|png|jpe?g)$')
  );
