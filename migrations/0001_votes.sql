CREATE TABLE votes (
    dataset TEXT NOT NULL,
    detection_id INTEGER NOT NULL,
    voter TEXT NOT NULL,
    correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
    PRIMARY KEY (dataset, detection_id, voter)
) WITHOUT ROWID;

CREATE TABLE vote_totals (
    dataset TEXT NOT NULL,
    detection_id INTEGER NOT NULL,
    correct INTEGER NOT NULL DEFAULT 0,
    incorrect INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dataset, detection_id)
) WITHOUT ROWID;

CREATE TRIGGER votes_insert AFTER INSERT ON votes BEGIN
    INSERT INTO vote_totals (dataset, detection_id, correct, incorrect)
    VALUES (NEW.dataset, NEW.detection_id, NEW.correct, 1 - NEW.correct)
    ON CONFLICT (dataset, detection_id) DO UPDATE SET
        correct = correct + excluded.correct,
        incorrect = incorrect + excluded.incorrect;
END;

CREATE TRIGGER votes_update AFTER UPDATE OF correct ON votes
WHEN NEW.correct != OLD.correct BEGIN
    UPDATE vote_totals
    SET correct = correct + NEW.correct - OLD.correct,
        incorrect = incorrect + OLD.correct - NEW.correct
    WHERE dataset = NEW.dataset AND detection_id = NEW.detection_id;
END;

CREATE TRIGGER votes_delete AFTER DELETE ON votes BEGIN
    UPDATE vote_totals
    SET correct = correct - OLD.correct,
        incorrect = incorrect - (1 - OLD.correct)
    WHERE dataset = OLD.dataset AND detection_id = OLD.detection_id;
END;
