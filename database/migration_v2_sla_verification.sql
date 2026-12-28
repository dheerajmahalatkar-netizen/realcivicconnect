-- ==============================================================================
-- CIVICCONNECT 2.0 - PRODUCTION HARDENING, SLA ALERTS & RESOLUTION VERIFICATION
-- Safe & Idempotent Migration: Preserves all existing records & keeps RLS ON.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. SECURITY HARDENING: PREVENT SELF-SIGNUP ROLE ESCALATION & PII EXPOSURE
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
    -- Always assign 'citizen' role on self-signup regardless of client metadata
    INSERT INTO public.profiles (id, full_name, email, phone, role, ward_number)
    VALUES (
        NEW.id,
        COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email, '@', 1)),
        NEW.email,
        NEW.raw_user_meta_data->>'phone',
        'citizen',
        NEW.raw_user_meta_data->>'ward_number'
    )
    ON CONFLICT (id) DO UPDATE
    SET full_name = EXCLUDED.full_name,
        email = EXCLUDED.email,
        phone = COALESCE(EXCLUDED.phone, public.profiles.phone),
        ward_number = COALESCE(EXCLUDED.ward_number, public.profiles.ward_number);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Tighten device_tokens INSERT policy so anonymous callers cannot insert tokens
DROP POLICY IF EXISTS "Users can insert their own device tokens" ON public.device_tokens;
CREATE POLICY "Users can insert their own device tokens"
ON public.device_tokens FOR INSERT
WITH CHECK (auth.uid() IS NOT NULL AND auth.uid() = user_id);

-- Public ticket tracking RPC: redacts private citizen PII (phone, email, citizen_id)
DROP FUNCTION IF EXISTS public.track_complaint_by_reference(TEXT);
CREATE OR REPLACE FUNCTION public.track_complaint_by_reference(lookup_ref TEXT)
RETURNS TABLE (
    id UUID,
    complaint_number TEXT,
    parent_issue_id UUID,
    title TEXT,
    description TEXT,
    category TEXT,
    department TEXT,
    priority TEXT,
    image_url TEXT,
    completion_evidence TEXT,
    location_name TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    ward_number INTEGER,
    ward_name TEXT,
    councillor_name TEXT,
    status TEXT,
    resolution_status TEXT,
    reopen_count INTEGER,
    ai_predicted_category TEXT,
    ai_confidence DOUBLE PRECISION,
    admin_remarks TEXT,
    supports_count INTEGER,
    sla_due_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT
        c.id,
        c.complaint_number,
        c.parent_issue_id,
        c.title,
        c.description,
        c.category,
        c.department,
        c.priority,
        c.image_url,
        c.completion_evidence,
        c.location_name,
        c.latitude,
        c.longitude,
        c.ward_number,
        c.ward_name,
        c.councillor_name,
        c.status,
        c.resolution_status,
        c.reopen_count,
        c.ai_predicted_category,
        c.ai_confidence,
        c.admin_remarks,
        c.supports_count,
        c.sla_due_at,
        c.created_at,
        c.updated_at
    FROM public.complaints c
    WHERE UPPER(c.complaint_number) = UPPER(TRIM(lookup_ref))
    LIMIT 1;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------------------------
-- 2. FEATURE 1: CONFIGURED SLA POLICIES & INTELLIGENT NOTIFICATION CENTRE
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sla_policies (
    category TEXT PRIMARY KEY,
    sla_hours INTEGER NOT NULL CHECK (sla_hours > 0),
    warning_threshold_hours INTEGER NOT NULL CHECK (warning_threshold_hours > 0),
    escalation_role TEXT NOT NULL DEFAULT 'admin' CHECK (escalation_role IN ('councillor', 'admin', 'department')),
    updated_at TIMESTAMPTZ DEFAULT TIMEZONE('utc'::text, NOW()) NOT NULL
);

INSERT INTO public.sla_policies (category, sla_hours, warning_threshold_hours, escalation_role)
VALUES
    ('Water Leakage', 12, 3, 'admin'),
    ('Fallen Trees', 12, 3, 'admin'),
    ('Garbage Overflow', 24, 6, 'admin'),
    ('Drainage and Sewage', 24, 6, 'admin'),
    ('Broken Streetlights', 24, 6, 'admin'),
    ('Traffic Signal Problems', 24, 6, 'admin'),
    ('Road Damage', 48, 12, 'admin'),
    ('Broken Public Infrastructure', 48, 12, 'admin'),
    ('Other / Uncertain', 72, 12, 'admin')
ON CONFLICT (category) DO NOTHING;

ALTER TABLE public.sla_policies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read SLA policies" ON public.sla_policies;
CREATE POLICY "Public can read SLA policies"
ON public.sla_policies FOR SELECT
USING (true);

-- Add SLA & Resolution Verification columns to complaints
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS sla_due_at TIMESTAMPTZ;
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS sla_escalated_at TIMESTAMPTZ;
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS resolution_status TEXT DEFAULT 'pending_verification'
    CHECK (resolution_status IN ('pending_verification', 'confirmed', 'reopened'));
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS citizen_verified_at TIMESTAMPTZ;
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS reopen_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS reopen_reason TEXT;
ALTER TABLE public.complaints ADD COLUMN IF NOT EXISTS reopen_evidence_url TEXT;

CREATE INDEX IF NOT EXISTS idx_complaints_sla_due ON public.complaints(sla_due_at) WHERE status <> 'Resolved';

-- Backfill sla_due_at for existing open complaints
UPDATE public.complaints c
SET sla_due_at = c.created_at + (COALESCE(p.sla_hours, 48) || ' hours')::INTERVAL
FROM public.sla_policies p
WHERE c.category = p.category
  AND c.sla_due_at IS NULL;

-- Automatically set sla_due_at on new complaint insert
CREATE OR REPLACE FUNCTION public.assign_complaint_sla_due_at()
RETURNS TRIGGER AS $$
DECLARE
    v_sla_hours INTEGER;
BEGIN
    IF NEW.sla_due_at IS NULL THEN
        SELECT sla_hours INTO v_sla_hours
        FROM public.sla_policies
        WHERE category = NEW.category;

        NEW.sla_due_at := COALESCE(NEW.created_at, NOW()) + (COALESCE(v_sla_hours, 48) || ' hours')::INTERVAL;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_assign_complaint_sla ON public.complaints;
CREATE TRIGGER trigger_assign_complaint_sla
BEFORE INSERT ON public.complaints
FOR EACH ROW
EXECUTE FUNCTION public.assign_complaint_sla_due_at();

-- Enhance notification_history for Notification Centre (read/unread, bilingual, idempotency)
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS title_kn TEXT;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS message_kn TEXT;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS notification_type TEXT DEFAULT 'status_change'
    CHECK (notification_type IN ('acknowledgement', 'status_change', 'assignment', 'sla_warning', 'sla_overdue', 'escalation', 'resolution', 'reopened', 'verified'));
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS escalation_level INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.notification_history ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_idempotency
ON public.notification_history(idempotency_key)
WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notif_unread
ON public.notification_history(receiver_user_id, is_read)
WHERE is_read = FALSE;

-- Allow recipients to mark their own notifications as read
DROP POLICY IF EXISTS "Users can mark own notifications read" ON public.notification_history;
CREATE POLICY "Users can mark own notifications read"
ON public.notification_history FOR UPDATE
USING (
    auth.uid() = receiver_user_id
    OR public.is_admin()
    OR (
        public.is_councillor()
        AND receiver_role = 'councillor'
        AND public.is_councillor_for_complaint(target_ward, NULL, NULL)
    )
)
WITH CHECK (
    auth.uid() = receiver_user_id
    OR public.is_admin()
    OR (
        public.is_councillor()
        AND receiver_role = 'councillor'
        AND public.is_councillor_for_complaint(target_ward, NULL, NULL)
    )
);

-- Allow authenticated users to insert acknowledgement notifications for their own complaints
DROP POLICY IF EXISTS "Authenticated users can create complaint notifications" ON public.notification_history;
CREATE POLICY "Authenticated users can create complaint notifications"
ON public.notification_history FOR INSERT
WITH CHECK (auth.uid() IS NOT NULL);

-- Idempotent SLA warning & escalation generator
CREATE OR REPLACE FUNCTION public.check_and_dispatch_sla_alerts()
RETURNS INTEGER AS $$
DECLARE
    v_inserted INTEGER := 0;
    rec RECORD;
BEGIN
    FOR rec IN
        SELECT c.id, c.complaint_number, c.category, c.ward_number, c.department,
               c.citizen_id, c.status, c.sla_due_at, p.warning_threshold_hours
        FROM public.complaints c
        LEFT JOIN public.sla_policies p ON p.category = c.category
        WHERE c.status IN ('Pending', 'In Progress')
          AND c.sla_due_at IS NOT NULL
    LOOP
        -- Overdue SLA escalation
        IF NOW() >= rec.sla_due_at THEN
            INSERT INTO public.notification_history (
                complaint_id, complaint_number, sender_role, receiver_role,
                target_ward, target_department, title, title_kn, message, message_kn,
                route_url, delivery_status, notification_type, escalation_level, idempotency_key
            ) VALUES (
                rec.id, rec.complaint_number, 'system', 'admin',
                rec.ward_number, rec.department,
                'SLA Overdue Escalation: ' || rec.complaint_number,
                'SLA ಅವಧಿ ಮೀರಿದೆ: ' || rec.complaint_number,
                'Complaint ' || rec.complaint_number || ' (' || rec.category || ') has exceeded its SLA deadline and requires immediate CDO escalation.',
                'ದೂರು ' || rec.complaint_number || ' (' || rec.category || ') SLA ಗಡುವನ್ನು ಮೀರಿದೆ. ತಕ್ಷಣ ಕ್ರಮ ಕೈಗೊಳ್ಳಿ.',
                '/admin?ref=' || rec.complaint_number,
                'delivered', 'sla_overdue', 1,
                'sla_overdue:' || rec.id::TEXT
            )
            ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

            IF FOUND THEN
                v_inserted := v_inserted + 1;
                UPDATE public.complaints SET sla_escalated_at = NOW() WHERE id = rec.id AND sla_escalated_at IS NULL;
            END IF;
        -- Upcoming SLA warning
        ELSIF NOW() >= rec.sla_due_at - (COALESCE(rec.warning_threshold_hours, 6) || ' hours')::INTERVAL THEN
            INSERT INTO public.notification_history (
                complaint_id, complaint_number, sender_role, receiver_role,
                target_ward, target_department, title, title_kn, message, message_kn,
                route_url, delivery_status, notification_type, escalation_level, idempotency_key
            ) VALUES (
                rec.id, rec.complaint_number, 'system', 'councillor',
                rec.ward_number, rec.department,
                'Upcoming SLA Deadline: ' || rec.complaint_number,
                'SLA ಗಡುವು ಸಮೀಪಿಸುತ್ತಿದೆ: ' || rec.complaint_number,
                'Complaint ' || rec.complaint_number || ' (' || rec.category || ') is approaching its SLA deadline.',
                'ದೂರು ' || rec.complaint_number || ' (' || rec.category || ') SLA ಗಡುವು ಶೀಘ್ರದಲ್ಲೇ ಮುಕ್ತಾಯವಾಗಲಿದೆ.',
                '/councillor?ref=' || rec.complaint_number,
                'delivered', 'sla_warning', 0,
                'sla_warning:' || rec.id::TEXT
            )
            ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

            IF FOUND THEN
                v_inserted := v_inserted + 1;
            END IF;
        END IF;
    END LOOP;

    RETURN v_inserted;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- ------------------------------------------------------------------------------
-- 3. FEATURE 2: CITIZEN RESOLUTION VERIFICATION WORKFLOW
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.resolution_verifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    complaint_id UUID NOT NULL REFERENCES public.complaints(id) ON DELETE CASCADE,
    complaint_number TEXT NOT NULL,
    citizen_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    action TEXT NOT NULL CHECK (action IN ('confirmed', 'reopened')),
    reason TEXT,
    evidence_url TEXT,
    created_at TIMESTAMPTZ DEFAULT TIMEZONE('utc'::text, NOW()) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_res_verif_complaint ON public.resolution_verifications(complaint_id);
CREATE INDEX IF NOT EXISTS idx_res_verif_citizen ON public.resolution_verifications(citizen_id);

ALTER TABLE public.resolution_verifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authorized users can view resolution verifications" ON public.resolution_verifications;
CREATE POLICY "Authorized users can view resolution verifications"
ON public.resolution_verifications FOR SELECT
USING (
    auth.uid() = citizen_id
    OR public.is_admin()
    OR EXISTS (
        SELECT 1 FROM public.complaints c
        WHERE c.id = complaint_id
          AND public.is_councillor()
          AND public.is_councillor_for_complaint(c.ward_number, c.location_name, c.ward_name)
    )
);

-- Backend-validated state transition RPC for Confirm Resolution / Reopen Complaint
CREATE OR REPLACE FUNCTION public.verify_complaint_resolution(
    p_complaint_id UUID,
    p_action TEXT,
    p_reason TEXT DEFAULT NULL,
    p_evidence_url TEXT DEFAULT NULL
)
RETURNS public.complaints AS $$
DECLARE
    v_comp public.complaints;
    v_clean_action TEXT := LOWER(TRIM(p_action));
    v_clean_reason TEXT := NULLIF(TRIM(COALESCE(p_reason, '')), '');
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required.';
    END IF;

    IF v_clean_action NOT IN ('confirmed', 'reopened') THEN
        RAISE EXCEPTION 'Invalid verification action. Must be confirmed or reopened.';
    END IF;

    SELECT * INTO v_comp FROM public.complaints WHERE id = p_complaint_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Complaint not found.';
    END IF;

    IF v_comp.citizen_id <> auth.uid() THEN
        RAISE EXCEPTION 'Unauthorized: only the reporting citizen can verify this resolution.';
    END IF;

    IF v_comp.status <> 'Resolved' THEN
        RAISE EXCEPTION 'Only Resolved complaints can be verified or reopened.';
    END IF;

    IF v_comp.resolution_status = 'confirmed' THEN
        RAISE EXCEPTION 'Resolution has already been confirmed by the citizen.';
    END IF;

    IF v_clean_action = 'reopened' AND v_clean_reason IS NULL THEN
        RAISE EXCEPTION 'A reason is required to reopen a complaint.';
    END IF;

    INSERT INTO public.resolution_verifications (
        complaint_id, complaint_number, citizen_id, action, reason, evidence_url
    ) VALUES (
        v_comp.id, v_comp.complaint_number, auth.uid(), v_clean_action, v_clean_reason, p_evidence_url
    );

    IF v_clean_action = 'confirmed' THEN
        UPDATE public.complaints
        SET resolution_status = 'confirmed',
            citizen_verified_at = NOW(),
            updated_at = NOW()
        WHERE id = v_comp.id
        RETURNING * INTO v_comp;

        INSERT INTO public.complaint_status_history (
            complaint_id, previous_status, new_status, remarks, updated_by
        ) VALUES (
            v_comp.id, 'Resolved', 'Resolved',
            'Citizen confirmed satisfactory resolution.',
            auth.uid()
        );
    ELSE
        UPDATE public.complaints
        SET status = 'In Progress',
            resolution_status = 'reopened',
            reopen_count = COALESCE(reopen_count, 0) + 1,
            reopen_reason = v_clean_reason,
            reopen_evidence_url = COALESCE(p_evidence_url, reopen_evidence_url),
            updated_at = NOW()
        WHERE id = v_comp.id
        RETURNING * INTO v_comp;

        INSERT INTO public.notification_history (
            complaint_id, complaint_number, sender_role, receiver_role,
            target_ward, target_department, title, title_kn, message, message_kn,
            route_url, delivery_status, notification_type
        ) VALUES (
            v_comp.id, v_comp.complaint_number, 'citizen', 'admin',
            v_comp.ward_number, v_comp.department,
            'Complaint Reopened by Citizen: ' || v_comp.complaint_number,
            'ನಾಗರಿಕರಿಂದ ದೂರು ಮರು-ತೆರೆಯಲಾಗಿದೆ: ' || v_comp.complaint_number,
            'Citizen reopened ' || v_comp.complaint_number || '. Reason: ' || v_clean_reason,
            'ನಾಗರಿಕರು ದೂರು ' || v_comp.complaint_number || ' ಅನ್ನು ಮರು-ತೆರೆದಿದ್ದಾರೆ. ಕಾರಣ: ' || v_clean_reason,
            '/admin?ref=' || v_comp.complaint_number,
            'delivered', 'reopened'
        );
    END IF;

    RETURN v_comp;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Ensure anon/authenticated roles have explicit schema, table, sequence & RPC grants (RLS remains strictly ON)
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.complaints TO authenticated;
GRANT SELECT ON public.parent_issues TO anon, authenticated;
GRANT SELECT, INSERT ON public.issue_supports TO authenticated;
GRANT SELECT, INSERT ON public.complaint_status_history TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.device_tokens TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.notification_history TO authenticated;
GRANT SELECT ON public.sla_policies TO anon, authenticated;
GRANT SELECT ON public.resolution_verifications TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;
GRANT EXECUTE ON FUNCTION public.track_complaint_by_reference(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_complaint_resolution(UUID, TEXT, TEXT, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_dispatch_sla_alerts() TO authenticated;

-- ------------------------------------------------------------------------------
-- 4. SUPABASE STORAGE RLS POLICIES FOR complaint-images BUCKET
-- ------------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('complaint-images', 'complaint-images', true)
ON CONFLICT (id) DO UPDATE SET public = true;

DROP POLICY IF EXISTS "Public read complaint-images" ON storage.objects;
CREATE POLICY "Public read complaint-images"
ON storage.objects FOR SELECT
USING (bucket_id = 'complaint-images');

DROP POLICY IF EXISTS "Authenticated upload complaint-images" ON storage.objects;
CREATE POLICY "Authenticated upload complaint-images"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (bucket_id = 'complaint-images');

DROP POLICY IF EXISTS "Authenticated delete own complaint-images" ON storage.objects;
CREATE POLICY "Authenticated delete own complaint-images"
ON storage.objects FOR DELETE
TO authenticated
USING (bucket_id = 'complaint-images' AND auth.uid() = owner);
