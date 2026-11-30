-- ============================================================================
-- VNStation P0/P1 Security Lockdown & Storage/Query Optimization Migration
-- ============================================================================

-- 1. Remove unauthenticated account takeover RPC and anon auth-user injection trigger
DROP FUNCTION IF EXISTS public.reset_account_password(text, text, text);
DROP TRIGGER IF EXISTS on_profile_before_insert_ensure_auth_user ON public.profiles;
DROP FUNCTION IF EXISTS public.ensure_profile_auth_user();

-- 2. Revoke all direct anon access to social tables
REVOKE ALL ON TABLE
  public.profiles,
  public.user_blocks,
  public.friendships,
  public.conversations,
  public.conversation_participants,
  public.messages,
  public.abuse_reports
FROM anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.profiles TO authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.user_blocks TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.friendships TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.conversations TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.conversation_participants TO authenticated;
GRANT SELECT, INSERT ON TABLE public.messages TO authenticated;
GRANT INSERT ON TABLE public.abuse_reports TO authenticated;

-- 3. Drop duplicate indexes
DROP INDEX IF EXISTS public.idx_profiles_friend_code;
DROP INDEX IF EXISTS public.idx_conversations_pair_high;

-- 4. Bound profile blob sizes on all new/updated writes (NOT VALID preserves existing legacy rows)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_avatar_url_max_len'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_avatar_url_max_len
      CHECK (avatar_url IS NULL OR octet_length(avatar_url) <= 262144) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_customization_max_len'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_customization_max_len
      CHECK (octet_length(customization::text) <= 393216) NOT VALID;
  END IF;
END $$;

-- 5. Restore cryptographic CSPRNG for Friend Code generation
CREATE OR REPLACE FUNCTION public.generate_unique_friend_code()
RETURNS text
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  alphabet CONSTANT text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  raw_bytes bytea;
  candidate text;
  i int;
  part_a text;
  part_b text;
  attempts int := 0;
BEGIN
  LOOP
    attempts := attempts + 1;
    IF attempts > 30 THEN
      RAISE EXCEPTION 'Could not allocate a unique friend code after 30 attempts';
    END IF;

    raw_bytes := extensions.gen_random_bytes(8);
    part_a := '';
    part_b := '';
    FOR i IN 0..3 LOOP
      part_a := part_a || substr(alphabet, 1 + (get_byte(raw_bytes, i) % 32), 1);
      part_b := part_b || substr(alphabet, 1 + (get_byte(raw_bytes, i + 4) % 32), 1);
    END LOOP;

    candidate := 'VNS-' || part_a || '-' || part_b;

    IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE friend_code = candidate) THEN
      RETURN candidate;
    END IF;
  END LOOP;
END;
$function$;

-- 6. Lock down all RLS policies strictly to authenticated users (ZERO auth.uid() IS NULL bypasses)
DROP POLICY IF EXISTS profiles_select ON public.profiles;
DROP POLICY IF EXISTS profiles_insert ON public.profiles;
DROP POLICY IF EXISTS profiles_update ON public.profiles;
DROP POLICY IF EXISTS profiles_delete ON public.profiles;

CREATE POLICY profiles_select ON public.profiles
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = user_id
    OR NOT public.is_blocked_between((SELECT auth.uid()), user_id)
  );

CREATE POLICY profiles_insert ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY profiles_update ON public.profiles
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY profiles_delete ON public.profiles
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS blocks_select ON public.user_blocks;
DROP POLICY IF EXISTS blocks_insert ON public.user_blocks;
DROP POLICY IF EXISTS blocks_delete ON public.user_blocks;

CREATE POLICY blocks_select ON public.user_blocks
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = blocker_id
    OR (SELECT auth.uid()) = blocked_id
  );

CREATE POLICY blocks_insert ON public.user_blocks
  FOR INSERT TO authenticated
  WITH CHECK (
    blocker_id <> blocked_id
    AND (SELECT auth.uid()) = blocker_id
  );

CREATE POLICY blocks_delete ON public.user_blocks
  FOR DELETE TO authenticated
  USING ((SELECT auth.uid()) = blocker_id);

DROP POLICY IF EXISTS friendships_select ON public.friendships;
DROP POLICY IF EXISTS friendships_insert ON public.friendships;
DROP POLICY IF EXISTS friendships_update ON public.friendships;
DROP POLICY IF EXISTS friendships_delete ON public.friendships;

CREATE POLICY friendships_select ON public.friendships
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = requester_id
    OR (SELECT auth.uid()) = recipient_id
  );

CREATE POLICY friendships_insert ON public.friendships
  FOR INSERT TO authenticated
  WITH CHECK (
    requester_id <> recipient_id
    AND status = 'pending'
    AND NOT public.is_blocked_between(requester_id, recipient_id)
    AND (SELECT auth.uid()) = requester_id
  );

CREATE POLICY friendships_update ON public.friendships
  FOR UPDATE TO authenticated
  USING (
    (SELECT auth.uid()) = recipient_id
    AND status = 'pending'
  )
  WITH CHECK (
    (SELECT auth.uid()) = recipient_id
    AND status = 'accepted'
    AND NOT public.is_blocked_between(requester_id, recipient_id)
  );

CREATE POLICY friendships_delete ON public.friendships
  FOR DELETE TO authenticated
  USING (
    (SELECT auth.uid()) = requester_id
    OR (SELECT auth.uid()) = recipient_id
  );

DROP POLICY IF EXISTS conversations_select ON public.conversations;
DROP POLICY IF EXISTS conversations_insert ON public.conversations;
DROP POLICY IF EXISTS conversations_update ON public.conversations;

CREATE POLICY conversations_select ON public.conversations
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = pair_low
    OR (SELECT auth.uid()) = pair_high
  );

CREATE POLICY conversations_insert ON public.conversations
  FOR INSERT TO authenticated
  WITH CHECK (
    pair_low < pair_high
    AND NOT public.is_blocked_between(pair_low, pair_high)
    AND public.are_accepted_friends(pair_low, pair_high)
    AND ((SELECT auth.uid()) = pair_low OR (SELECT auth.uid()) = pair_high)
  );

CREATE POLICY conversations_update ON public.conversations
  FOR UPDATE TO authenticated
  USING (
    (SELECT auth.uid()) = pair_low
    OR (SELECT auth.uid()) = pair_high
  )
  WITH CHECK (
    pair_low < pair_high
    AND ((SELECT auth.uid()) = pair_low OR (SELECT auth.uid()) = pair_high)
  );

DROP POLICY IF EXISTS participants_select ON public.conversation_participants;
DROP POLICY IF EXISTS participants_insert ON public.conversation_participants;
DROP POLICY IF EXISTS participants_update ON public.conversation_participants;

CREATE POLICY participants_select ON public.conversation_participants
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = user_id
    OR EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = conversation_participants.conversation_id
        AND (c.pair_low = (SELECT auth.uid()) OR c.pair_high = (SELECT auth.uid()))
    )
  );

CREATE POLICY participants_insert ON public.conversation_participants
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = conversation_participants.conversation_id
        AND (c.pair_low = conversation_participants.user_id OR c.pair_high = conversation_participants.user_id)
        AND (c.pair_low = (SELECT auth.uid()) OR c.pair_high = (SELECT auth.uid()))
    )
  );

CREATE POLICY participants_update ON public.conversation_participants
  FOR UPDATE TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS messages_select ON public.messages;
DROP POLICY IF EXISTS messages_insert ON public.messages;

CREATE POLICY messages_select ON public.messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND (c.pair_low = (SELECT auth.uid()) OR c.pair_high = (SELECT auth.uid()))
    )
  );

CREATE POLICY messages_insert ON public.messages
  FOR INSERT TO authenticated
  WITH CHECK (
    char_length(btrim(body)) >= 1
    AND char_length(btrim(body)) <= 2000
    AND (SELECT auth.uid()) = sender_id
    AND EXISTS (
      SELECT 1 FROM public.conversations c
      WHERE c.id = messages.conversation_id
        AND (c.pair_low = messages.sender_id OR c.pair_high = messages.sender_id)
        AND NOT public.is_blocked_between(c.pair_low, c.pair_high)
        AND public.are_accepted_friends(c.pair_low, c.pair_high)
    )
  );

DROP POLICY IF EXISTS reports_insert ON public.abuse_reports;

CREATE POLICY reports_insert ON public.abuse_reports
  FOR INSERT TO authenticated
  WITH CHECK (
    reporter_id <> target_user_id
    AND (SELECT auth.uid()) = reporter_id
  );

-- 7. Harden sync_client_profile (require auth.uid(), never steal another user's friend_code)
CREATE OR REPLACE FUNCTION public.sync_client_profile(
  p_user_id uuid,
  p_username text,
  p_display_name text,
  p_friend_code text,
  p_bio text DEFAULT ''::text,
  p_avatar_preset text DEFAULT 'aoko'::text,
  p_avatar_url text DEFAULT NULL::text,
  p_presence text DEFAULT 'online'::text,
  p_currently_playing text DEFAULT NULL::text,
  p_customization jsonb DEFAULT NULL::jsonb,
  p_privacy jsonb DEFAULT NULL::jsonb
)
RETURNS public.profiles
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_existing_code text;
  v_clean_code text := upper(trim(COALESCE(p_friend_code, '')));
  v_clean_username text := trim(COALESCE(p_username, ''));
  v_clean_display text := substr(trim(COALESCE(NULLIF(p_display_name, ''), p_username, 'Reader')), 1, 48);
  v_clean_avatar text := CASE
    WHEN p_avatar_preset IN ('aoko', 'stella', 'kurisu', 'sakura', 'nocturne', 'ember') THEN p_avatar_preset
    ELSE 'aoko'
  END;
  v_clean_presence text := CASE
    WHEN p_presence IN ('online', 'away', 'offline') THEN p_presence
    ELSE 'online'
  END;
  v_result public.profiles;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id is required';
  END IF;

  IF v_uid IS NULL OR v_uid <> p_user_id THEN
    RAISE EXCEPTION 'Authentication required to sync your profile';
  END IF;

  SELECT friend_code INTO v_existing_code
  FROM public.profiles
  WHERE user_id = p_user_id;

  IF v_clean_code !~ '^VNS-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$'
     OR EXISTS (
       SELECT 1 FROM public.profiles
       WHERE friend_code = v_clean_code
         AND user_id <> p_user_id
     ) THEN
    v_clean_code := COALESCE(v_existing_code, public.generate_unique_friend_code());
  END IF;

  IF v_clean_username !~ '^[a-zA-Z0-9_]{3,24}$' THEN
    v_clean_username := 'reader_' || substr(replace(p_user_id::text, '-', ''), 1, 6);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.profiles
    WHERE lower(username) = lower(v_clean_username)
      AND user_id <> p_user_id
  ) THEN
    v_clean_username := substr(v_clean_username, 1, 18) || '_' || substr(replace(p_user_id::text, '-', ''), 1, 4);
  END IF;

  INSERT INTO public.profiles (
    user_id, username, display_name, friend_code, bio, avatar_preset, avatar_url,
    presence, currently_playing, customization, privacy, updated_at
  ) VALUES (
    p_user_id,
    v_clean_username,
    v_clean_display,
    v_clean_code,
    substr(COALESCE(p_bio, ''), 1, 600),
    v_clean_avatar,
    p_avatar_url,
    v_clean_presence,
    p_currently_playing,
    COALESCE(p_customization, '{"theme":"midnight-console","layout":"myspace-classic","accentColor":"#9db4ff","backgroundUrl":null,"statusLine":"Reading visual novels on VNStation","nowListening":"","featuredVn":null,"favoriteVns":[],"featuredCharacter":null}'::jsonb),
    COALESCE(p_privacy, '{"profileVisibility":"friends","showOnlineStatus":true,"showCurrentlyPlaying":true,"showFriendsList":true,"featuredVnsVisibility":"friends","allowFriendRequestsByCode":true}'::jsonb),
    timezone('utc', now())
  )
  ON CONFLICT (user_id) DO UPDATE SET
    username          = EXCLUDED.username,
    display_name      = EXCLUDED.display_name,
    friend_code       = EXCLUDED.friend_code,
    bio               = EXCLUDED.bio,
    avatar_preset     = EXCLUDED.avatar_preset,
    avatar_url        = EXCLUDED.avatar_url,
    presence          = EXCLUDED.presence,
    currently_playing = EXCLUDED.currently_playing,
    customization     = COALESCE(p_customization, public.profiles.customization),
    privacy           = COALESCE(p_privacy, public.profiles.privacy),
    updated_at        = timezone('utc', now())
  RETURNING * INTO v_result;

  RETURN v_result;
END;
$function$;

-- 8. Harden & optimize pull_social_snapshot
DROP FUNCTION IF EXISTS public.pull_social_snapshot(uuid, timestamptz, integer);

CREATE OR REPLACE FUNCTION public.pull_social_snapshot(
  p_user_id uuid,
  p_messages_since timestamptz DEFAULT NULL::timestamptz,
  p_per_conversation_limit integer DEFAULT 60,
  p_profiles_since timestamptz DEFAULT NULL::timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid := (SELECT auth.uid());
  v_limit integer := LEAST(GREATEST(COALESCE(p_per_conversation_limit, 60), 10), 200);
  v_blocks jsonb;
  v_friendships jsonb;
  v_conversations jsonb;
  v_profiles jsonb;
  v_messages jsonb;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'p_user_id is required';
  END IF;

  IF v_caller IS NULL OR v_caller <> p_user_id THEN
    RAISE EXCEPTION 'Authentication required to pull your social snapshot';
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(b)), '[]'::jsonb)
  INTO v_blocks
  FROM (
    SELECT * FROM public.user_blocks WHERE blocker_id = p_user_id
    UNION ALL
    SELECT * FROM public.user_blocks WHERE blocked_id = p_user_id
  ) b;

  SELECT COALESCE(jsonb_agg(to_jsonb(f)), '[]'::jsonb)
  INTO v_friendships
  FROM (
    SELECT * FROM public.friendships WHERE requester_id = p_user_id
    UNION ALL
    SELECT * FROM public.friendships WHERE recipient_id = p_user_id
  ) f;

  SELECT COALESCE(jsonb_agg(to_jsonb(c) ORDER BY c.updated_at DESC), '[]'::jsonb)
  INTO v_conversations
  FROM (
    SELECT * FROM public.conversations WHERE pair_low = p_user_id
    UNION ALL
    SELECT * FROM public.conversations WHERE pair_high = p_user_id
  ) c;

  WITH peer_ids AS (
    SELECT blocked_id AS peer_id FROM public.user_blocks WHERE blocker_id = p_user_id
    UNION
    SELECT blocker_id AS peer_id FROM public.user_blocks WHERE blocked_id = p_user_id
    UNION
    SELECT recipient_id AS peer_id FROM public.friendships WHERE requester_id = p_user_id
    UNION
    SELECT requester_id AS peer_id FROM public.friendships WHERE recipient_id = p_user_id
    UNION
    SELECT pair_high AS peer_id FROM public.conversations WHERE pair_low = p_user_id
    UNION
    SELECT pair_low AS peer_id FROM public.conversations WHERE pair_high = p_user_id
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(p)), '[]'::jsonb)
  INTO v_profiles
  FROM public.profiles p
  JOIN peer_ids pid ON pid.peer_id = p.user_id
  WHERE p.user_id <> p_user_id
    AND (p_profiles_since IS NULL OR p.updated_at > p_profiles_since);

  SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY m.created_at DESC), '[]'::jsonb)
  INTO v_messages
  FROM (
    SELECT msg.*
    FROM (
      SELECT id FROM public.conversations WHERE pair_low = p_user_id
      UNION ALL
      SELECT id FROM public.conversations WHERE pair_high = p_user_id
    ) c
    CROSS JOIN LATERAL (
      SELECT m.*
      FROM public.messages m
      WHERE m.conversation_id = c.id
        AND (p_messages_since IS NULL OR m.created_at > p_messages_since)
      ORDER BY m.created_at DESC
      LIMIT v_limit
    ) msg
  ) m;

  RETURN jsonb_build_object(
    'ok', true,
    'blocks', v_blocks,
    'friendships', v_friendships,
    'conversations', v_conversations,
    'profiles', v_profiles,
    'messages', v_messages,
    'server_time', now()
  );
END;
$function$;

-- 9. Harden send_direct_message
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
SET search_path TO 'public'
AS $function$
DECLARE
  v_caller uuid := (SELECT auth.uid());
  v_low uuid;
  v_high uuid;
  v_conv_id uuid;
  v_ts timestamptz := now();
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
    COALESCE(NULLIF(btrim(p_client_message_id), ''), gen_random_uuid()::text),
    p_body,
    v_ts
  )
  ON CONFLICT (conversation_id, sender_id, client_message_id) DO UPDATE SET
    body = EXCLUDED.body
  RETURNING * INTO v_msg;

  RETURN jsonb_build_object(
    'ok', true,
    'conversation_id', v_conv_id,
    'message', to_jsonb(v_msg)
  );
END;
$function$;

-- 10. Revoke EXECUTE from PUBLIC & anon on all social RPCs, grant to authenticated
REVOKE EXECUTE ON FUNCTION public.are_accepted_friends(uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.is_blocked_between(uuid, uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.generate_unique_friend_code() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.sync_client_profile(uuid, text, text, text, text, text, text, text, text, jsonb, jsonb) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.pull_social_snapshot(uuid, timestamptz, integer, timestamptz) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.send_direct_message(uuid, uuid, uuid, uuid, text, text, timestamptz) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.are_accepted_friends(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_blocked_between(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.generate_unique_friend_code() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_client_profile(uuid, text, text, text, text, text, text, text, text, jsonb, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pull_social_snapshot(uuid, timestamptz, integer, timestamptz) TO authenticated;
GRANT EXECUTE ON FUNCTION public.send_direct_message(uuid, uuid, uuid, uuid, text, text, timestamptz) TO authenticated;

-- 11. Provision Supabase Storage bucket for profile avatars & banners
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'profile-media',
  'profile-media',
  true,
  1048576,
  ARRAY['image/webp', 'image/png', 'image/jpeg']
)
ON CONFLICT (id) DO UPDATE SET
  public = true,
  file_size_limit = 1048576,
  allowed_mime_types = ARRAY['image/webp', 'image/png', 'image/jpeg'];

DROP POLICY IF EXISTS profile_media_public_read ON storage.objects;
DROP POLICY IF EXISTS profile_media_auth_insert ON storage.objects;
DROP POLICY IF EXISTS profile_media_auth_update ON storage.objects;
DROP POLICY IF EXISTS profile_media_auth_delete ON storage.objects;

CREATE POLICY profile_media_public_read ON storage.objects
  FOR SELECT TO public
  USING (bucket_id = 'profile-media');

CREATE POLICY profile_media_auth_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'profile-media'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

CREATE POLICY profile_media_auth_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'profile-media'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  )
  WITH CHECK (
    bucket_id = 'profile-media'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

CREATE POLICY profile_media_auth_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'profile-media'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );
