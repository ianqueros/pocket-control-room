package main

import (
	"bytes"
	"net/url"
	"path"
	"slices"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

var resolverKey = parser.NewContextKey()

// Raw HTML stays disabled: Goldmark omits it unless html.WithUnsafe is set.
var markdown = goldmark.New(
	goldmark.WithExtensions(extension.GFM),
	goldmark.WithParserOptions(
		parser.WithAutoHeadingID(),
		parser.WithASTTransformers(util.Prioritized(linkTransformer{}, 1000)),
	),
)

// linkResolver maps link destinations in one task file to app URLs.
type linkResolver struct {
	status string // status folder of the source file
	bySlug map[string][]*Task
}

// resolve returns the destination to keep, or false to render the link as text.
func (lr *linkResolver) resolve(dest string) (string, bool) {
	if strings.HasPrefix(dest, "#") {
		return dest, true
	}
	u, err := url.Parse(dest)
	if err != nil {
		return "", false
	}
	switch {
	case u.Scheme == "http" || u.Scheme == "https" || u.Scheme == "mailto":
		return dest, true
	case u.Scheme != "" || u.Host != "" || u.Path == "" || strings.HasPrefix(u.Path, "/"):
		return "", false
	}

	return lr.resolveTaskLink(u)
}

func (lr *linkResolver) resolveTaskLink(u *url.URL) (string, bool) {
	dir, file := path.Split(path.Join(lr.status, u.Path))
	if !slices.Contains(statuses, strings.TrimSuffix(dir, "/")) {
		return "", false
	}
	slug, isResult, ok := parseName(file)
	if !ok {
		return "", false
	}
	tasks := lr.bySlug[slug]
	if len(tasks) == 0 {
		return "", false
	}
	out := "/tasks/" + slug
	if !isResult && len(tasks) == 1 && tasks[0].Brief != "" && tasks[0].Result != "" {
		out += "?view=brief"
	}
	if u.Fragment != "" {
		out += "#" + u.EscapedFragment()
	}
	return out, true
}

type imageKind int

const (
	imageText     imageKind = iota // show the alt text only
	imageLocal                     // an image file in the task tree, served by the image route
	imageExternal                  // an outside URL: Pocket never loads it, so show it as a link
)

// image classifies an image destination; for a local image it returns the image route URL.
func (lr *linkResolver) image(dest string) (imageKind, string) {
	u, err := url.Parse(dest)
	if err != nil {
		return imageText, ""
	}
	switch {
	case (u.Scheme == "http" || u.Scheme == "https") && u.Host != "":
		return imageExternal, u.String()
	case u.Scheme != "" || u.Host != "" || u.Path == "" || strings.HasPrefix(u.Path, "/"):
		return imageText, ""
	}
	p := path.Join(lr.status, u.Path)
	if _, ok := imageType(p); !ok {
		return imageText, ""
	}
	return imageLocal, imageURL(p)
}

func insideLink(n ast.Node) bool {
	for p := n.Parent(); p != nil; p = p.Parent() {
		if _, ok := p.(*ast.Link); ok {
			return true
		}
	}
	return false
}

// linkTransformer rewrites task links and images, and turns other links and images into text.
type linkTransformer struct{}

func (linkTransformer) Transform(doc *ast.Document, _ text.Reader, pc parser.Context) {
	lr := pc.Get(resolverKey).(*linkResolver)
	var unwrap, wrap []ast.Node
	var external []*ast.Image
	_ = ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n := n.(type) {
		case *ast.Link:
			if dest, ok := lr.resolve(string(n.Destination)); ok {
				n.Destination = []byte(dest)
			} else {
				unwrap = append(unwrap, n)
			}
		case *ast.Image:
			kind, dest := lr.image(string(n.Destination))
			switch {
			case kind == imageLocal:
				n.Destination = []byte(dest)
				n.SetAttributeString("loading", []byte("lazy"))
				if !insideLink(n) {
					wrap = append(wrap, n)
				}
			case kind == imageExternal && !insideLink(n):
				n.Destination = []byte(dest)
				external = append(external, n)
			default:
				unwrap = append(unwrap, n)
			}
		}
		return ast.WalkContinue, nil
	})
	// A tap on a task image opens the full file.
	for _, n := range wrap {
		img := n.(*ast.Image)
		link := ast.NewLink()
		link.Destination = img.Destination
		link.SetAttributeString("class", []byte("task-image"))
		n.Parent().ReplaceChild(n.Parent(), n, link)
		link.AppendChild(link, n)
	}
	// Show the alt text and the outside URL as a link instead of loading the image.
	for _, img := range external {
		parent := img.Parent()
		link := ast.NewLink()
		link.Destination = img.Destination
		link.SetAttributeString("class", []byte("external-image"))
		link.AppendChild(link, ast.NewString(img.Destination))
		parent.InsertAfter(parent, img, ast.NewString([]byte(")")))
		parent.InsertAfter(parent, img, link)
		parent.InsertAfter(parent, img, ast.NewString([]byte(" (external image: ")))
		unwrap = append(unwrap, img)
	}
	for _, n := range unwrap {
		parent := n.Parent()
		for c := n.FirstChild(); c != nil; {
			next := c.NextSibling()
			parent.InsertBefore(parent, n, c)
			c = next
		}
		parent.RemoveChild(parent, n)
	}
}

func renderMarkdown(src []byte, lr *linkResolver) (string, error) {
	ctx := parser.NewContext()
	ctx.Set(resolverKey, lr)
	var buf bytes.Buffer
	if err := markdown.Convert(src, &buf, parser.WithContext(ctx)); err != nil {
		return "", err
	}
	return buf.String(), nil
}
